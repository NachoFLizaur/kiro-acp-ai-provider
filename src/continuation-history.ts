import { createHash } from "node:crypto"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import type { PendingToolCall } from "./ipc-server"
import { normalizeUserText } from "./user-message"
import { toolCallArgumentsMatch } from "./tool-call-identity"

const MAX_MESSAGES = 4096

export interface ContinuationHistory {
  hashes: string[]
  prunedHashes: string[]
  size: number
  digest: string
  query?: string
  parts: Array<[string, string]>
  resultNames: Array<[string, string]>
}

function canonical(value: unknown): unknown {
  if (value instanceof Uint8Array) return Buffer.from(value).toString("base64")
  if (value instanceof URL) return value.toString()
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map(key => [key, canonical((value as Record<string, unknown>)[key])])
    )
  return value
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex")
}

function toolInput(value: unknown): unknown {
  if (typeof value === "string") { try { return JSON.parse(value) } catch {} }
  return value
}

function partDigest(part: unknown): string {
  const value = part as { type?: string; input?: unknown }
  return digest(value.type === "tool-call" ? { ...value, input: toolInput(value.input) } : part)
}

function hashes(prompt: LanguageModelV3Prompt, pruneTools = false): string[] {
  return prompt
    .filter(message => message.role !== "system")
    .map(message =>
      digest({
        role: message.role,
        content: message.content
          .filter(
            part =>
              !pruneTools || message.role !== "assistant" || part.type !== "tool-call" && part.type !== "tool-result"
          )
          .map(part => {
            if (message.role === "user" && part.type === "text") return { ...part, text: normalizeUserText(part.text) }
            if (part.type === "tool-call") return { ...part, input: toolInput(part.input) }
            if (part.type === "tool-result")
              return { type: part.type, toolCallId: part.toolCallId, toolName: part.toolName }
            return part
          })
      })
    )
}

/** Retain bounded hashes rather than bodies so history evidence cannot retain prompt text. */
export function captureContinuationHistory(
  prompt: LanguageModelV3Prompt,
  queryIndex = prompt.findLastIndex(message => message.role === "user")
): ContinuationHistory | undefined {
  try {
    const all = hashes(prompt), query = prompt[queryIndex]
    const parts = new Map<string, string>(), resultNames = new Map<string, string>()
    for (const message of prompt)
      if (message.role === "assistant" || message.role === "tool")
        for (const part of message.content) {
          if (part.type !== "tool-call" && part.type !== "tool-result") continue
          const key = digest([part.type, part.toolCallId]), value = partDigest(part), previous = parts.get(key)
          parts.set(key, previous && previous !== value ? "conflict" : value)
          if (part.type === "tool-result") resultNames.set(key, digest(part.toolName))
          if (parts.size > MAX_MESSAGES) return undefined
        }
    return {
      hashes: all.slice(-MAX_MESSAGES),
      prunedHashes: hashes(prompt, true).slice(-MAX_MESSAGES),
      size: all.length,
      digest: digest(all),
      parts: [...parts],
      resultNames: [...resultNames],
      ...(query ? { query: hashes([query])[0] } : {})
    }
  } catch { return undefined }
}

/** Check identity and retained overlap before delivery so unknown nonempty histories refuse. */
export function compatibleContinuation(
  history: ContinuationHistory | undefined,
  prompt: LanguageModelV3Prompt,
  calls: ReadonlyMap<string, PendingToolCall>,
  resultIds: readonly string[],
  mediaMessages: ReadonlySet<number> = new Set(),
  allowEmpty = true
): boolean {
  return checkContinuation(history, prompt, calls, resultIds, mediaMessages, allowEmpty, false)
}

/** @internal Require pending-batch identity before retirement so history alone cannot cancel. */
export function continuationIdentityMatches(
  history: ContinuationHistory | undefined,
  prompt: LanguageModelV3Prompt,
  calls: ReadonlyMap<string, PendingToolCall>,
  resultIds: readonly string[]
): boolean {
  return checkContinuation(history, prompt, calls, resultIds, new Set(), false, true)
}

function checkContinuation(
  history: ContinuationHistory | undefined,
  prompt: LanguageModelV3Prompt,
  calls: ReadonlyMap<string, PendingToolCall>,
  resultIds: readonly string[],
  mediaMessages: ReadonlySet<number>,
  allowEmpty: boolean,
  identityOnly: boolean
): boolean {
  if (!history && !identityOnly) return false
  try {
    const wanted = new Set(resultIds.filter(id => calls.has(id))),
      announced = new Map<string, number>(),
      results = new Map<string, number>()
    const mediaResults = new Set<number>()
    for (const index of mediaMessages)
      for (let previous = index - 1; previous >= 0 && prompt[previous].role === "tool"; previous--)
        mediaResults.add(previous)
    const recordedParts = new Map(history?.parts), resultNames = new Map(history?.resultNames)
    let boundary = prompt.length
    for (const [index, message] of prompt.entries()) {
      if (message.role !== "assistant" && message.role !== "tool") continue
      for (const part of message.content) {
        if (
          (part.type === "tool-call" || part.type === "tool-result") &&
          (!identityOnly || calls.has(part.toolCallId))
        ) {
          const key = digest([part.type, part.toolCallId]), previous = recordedParts.get(key)
          // Ignore old output only after settled-result identity matches, never for pending parts.
          if (
            previous &&
            previous !== partDigest(part) &&
            (part.type !== "tool-result" ||
              calls.has(part.toolCallId) ||
              previous === "conflict" ||
              resultNames.get(key) !== digest(part.toolName))
          )
            return false
        }
        if ((part.type !== "tool-call" && part.type !== "tool-result") || !calls.has(part.toolCallId)) continue
        const call = calls.get(part.toolCallId)!
        if (
          part.toolName !== call.toolName &&
          !(part.type === "tool-result" && mediaResults.has(index) && announced.has(part.toolCallId))
        )
          return false
        if (part.type === "tool-call") {
          if (announced.has(part.toolCallId) || !toolCallArgumentsMatch(call, toolInput(part.input))) return false
          announced.set(part.toolCallId, index)
        } else {
          if (results.has(part.toolCallId)) return false
          results.set(part.toolCallId, index)
        }
        if (wanted.has(part.toolCallId)) boundary = Math.min(boundary, index)
      }
    }
    if (
      !wanted.size ||
      [...wanted].some(id => !results.has(id)) ||
      [...results].some(([id, index]) => announced.has(id) && announced.get(id)! >= index)
    )
      return false
    if (identityOnly || !history) return identityOnly
    const retained = hashes(prompt.slice(0, boundary).filter((message, index) => {
      if (mediaMessages.has(index)) return false
      if (message.role !== "assistant" && message.role !== "tool") return true
      return !message.content.every(
        part =>
          (part.type === "tool-call" || part.type === "tool-result") &&
          !recordedParts.has(digest([part.type, part.toolCallId]))
      )
    }))
    const known = new Set([...history.hashes, ...history.prunedHashes])
    const nextPosition = (hash: string, cursor: number): number =>
      history.hashes.findIndex(
        (value, index) => index >= cursor && (value === hash || history.prunedHashes[index] === hash)
      )
    let overlapCursor = 0
    let overlap = false
    const inPlace = new Set<string>()
    for (const [index, message] of prompt.entries()) {
      if (message.role === "system" || mediaMessages.has(index)) continue
      const hash = hashes([message])[0]
      if (!known.has(hash) && hash !== history.query) continue
      overlap = true
      const activeTools = known.has(hash) && (message.role === "assistant"
        ? message.content.some(part => part.type === "tool-call") && message.content.every(part =>
          part.type !== "tool-call" && part.type !== "tool-result" || calls.has(part.toolCallId))
        : message.role === "tool" &&
        message.content.every(part => part.type === "tool-result" && calls.has(part.toolCallId)))
      // A new message may repeat an earlier one, but only while that one is still in place.
      if (index >= boundary && message.role === "user" && inPlace.has(hash) && inPlace.has(history.query ?? hash))
        continue
      if (index >= boundary && !activeTools) return false
      inPlace.add(hash)
      if (known.has(hash)) {
        const next = nextPosition(hash, overlapCursor)
        if (next < 0) return false
        overlapCursor = next + 1
      }
    }
    const exact = retained.length === history.size && digest(retained) === history.digest
    if (!overlap && !exact) return allowEmpty && retained.length === 0
    // Check retained overlap before skipping so an evicted prefix cannot authorize replacement.
    let cursor = 0
    if (!exact) for (const hash of retained) {
      const next = nextPosition(hash, cursor)
      if (next < 0 && hash === history.query && !known.has(hash) && cursor === 0) continue
      if (next < 0) return false
      cursor = next + 1
    }
    return true
  } catch { return false }
}

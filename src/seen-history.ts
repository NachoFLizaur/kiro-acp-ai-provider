import { createHash } from "node:crypto"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { hashPromptMessages } from "./session-affinity"

/** How much of the host's history one Kiro session was given: a message count, possibly zero, and one hash over them. */
export interface SeenHistory {
  count: number
  digest: string
  /** Parts of it, as message positions without system messages, that had no room in a prompt and are still to be told. */
  owed?: Array<[start: number, end: number]>
}

export interface HistoryRange { start: number; end: number }

const MAX_SESSIONS = 1024
const clients = new WeakMap<object, Map<string, SeenHistory>>()

function digest(hashes: string[]): string { return createHash("sha256").update(hashes.join("\n")).digest("hex") }

export function describeHistory(prompt: LanguageModelV3Prompt, owed: HistoryRange[] = []): SeenHistory {
  const hashes = hashPromptMessages(prompt)
  const position = (index: number) => prompt.slice(0, index).filter(message => message.role !== "system").length
  return { count: hashes.length, digest: digest(hashes),
    ...(owed.length ? { owed: owed.map(({ start, end }): [number, number] => [position(start), position(end)]) } : {}) }
}

function owedRanges(prompt: LanguageModelV3Prompt, { owed, count }: SeenHistory): HistoryRange[] {
  const indexes = prompt.flatMap((message, index) => message.role === "system" ? [] : [index])
  return (Array.isArray(owed) ? owed : []).flatMap(range => {
    const [start, end] = Array.isArray(range) ? range : []
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start! < 0 || start! >= end! || end! > count) return []
    return [{ start: indexes[start!]!, end: indexes[end!] ?? prompt.length }]
  })
}

export function rememberSeen(client: object, sessionId: string, seen: SeenHistory): void {
  const sessions = clients.get(client) ?? new Map<string, SeenHistory>()
  clients.set(client, sessions)
  sessions.delete(sessionId)
  sessions.set(sessionId, seen)
  if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value!)
}

export function rememberedSeen(client: object, sessionId: string): SeenHistory | undefined {
  return clients.get(client)?.get(sessionId)
}

export function forgetSeen(client: object, sessionId: string): void { clients.get(client)?.delete(sessionId) }

/** The largest seen part that this history starts with; an edited or shortened history has none. */
function largestSeen(prompt: LanguageModelV3Prompt, marks: Array<SeenHistory | undefined>): SeenHistory | undefined {
  const hashes = hashPromptMessages(prompt)
  return marks.filter(mark => mark && Number.isSafeInteger(mark.count) && mark.count >= 0 &&
    mark.count <= hashes.length && digest(hashes.slice(0, mark.count)) === mark.digest)
    .sort((a, b) => b!.count - a!.count)[0]
}

export function answers(message: LanguageModelV3Prompt[number]): boolean {
  if (message.role === "tool") return true
  return message.role === "assistant" && message.content.some(part =>
    part.type === "tool-call" || part.type === "tool-result" || part.type === "text" && part.text.trim() !== "")
}

/**
 * Compare a history with what its session was given. `missed` starts at the first later user message that
 * someone else has answered; a message without an answer is part of the new query or was never sent.
 */
export function compareSeen(
  prompt: LanguageModelV3Prompt,
  marks: Array<SeenHistory | undefined>,
  isUserMessage: (index: number) => boolean,
  queryStart: number
): { seen: SeenHistory; owed: HistoryRange[]; missed?: HistoryRange } | undefined {
  const seen = largestSeen(prompt, marks)
  if (!seen) return
  const owed = owedRanges(prompt, seen)
  const lastAnswer = prompt.findLastIndex(answers)
  let position = 0
  for (const [index, message] of prompt.entries()) {
    if (message.role === "system" || position++ < seen.count || !isUserMessage(index)) continue
    return index < lastAnswer && index < queryStart ? { seen, owed, missed: { start: index, end: queryStart } } : { seen, owed }
  }
  return { seen, owed }
}

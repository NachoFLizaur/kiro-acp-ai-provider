import { createHash } from "node:crypto"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { hashPromptMessages } from "./session-affinity"

/** How much of the host's history one Kiro session was given: a message count, possibly zero, and one hash over them. */
export interface SeenHistory { count: number; digest: string }

const MAX_SESSIONS = 1024
const clients = new WeakMap<object, Map<string, SeenHistory>>()

function digest(hashes: string[]): string { return createHash("sha256").update(hashes.join("\n")).digest("hex") }

export function describeHistory(prompt: LanguageModelV3Prompt): SeenHistory {
  const hashes = hashPromptMessages(prompt)
  return { count: hashes.length, digest: digest(hashes) }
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
): { seen: SeenHistory; missed?: { start: number; end: number } } | undefined {
  const seen = largestSeen(prompt, marks)
  if (!seen) return
  const lastAnswer = prompt.findLastIndex(answers)
  let position = 0
  for (const [index, message] of prompt.entries()) {
    if (message.role === "system" || position++ < seen.count || !isUserMessage(index)) continue
    return index < lastAnswer && index < queryStart ? { seen, missed: { start: index, end: queryStart } } : { seen }
  }
  return { seen }
}

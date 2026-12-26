import type { SessionUpdate } from "./acp-client"

/**
 * A stall of one request, as told to `onStall` listeners: one `start`, a `change` for each new notice, and one `end`.
 * `id` is unique to the stall, `sessionId` is the request's `x-opencode-session-id`, `notice` is the text that the
 * stream would show, and `since` is the time of the last activity before the stall (epoch ms).
 */
export type KiroACPStallEvent =
  | { id: string; sessionId?: string; state: "start" | "change"; notice: string; since: number }
  | { id: string; sessionId?: string; state: "end" }

/** Answers a `start` with `true`, or a promise of it, to show the stall instead of the stream. */
export type KiroACPStallListener = (event: KiroACPStallEvent) => boolean | void | Promise<boolean | void>

/** Updates about Kiro's request to the model. None of them is output of the turn. */
export const STALL_UPDATES: ReadonlySet<string> = new Set(["stream_stall_notice", "retry_warning", "stream_discarded"])

function optionalCount(value: unknown): value is number | undefined {
  return value === undefined || Number.isSafeInteger(value) && (value as number) >= 0
}

/** Describe a problem that Kiro reports, in the SDK's own words. Other and malformed updates give undefined. */
export function stallNotice(update: SessionUpdate): string | undefined {
  if (typeof update.message !== "string") return
  if (update.sessionUpdate === "stream_stall_notice")
    return "Kiro: the model's response paused - waiting for it to resume."
  if (update.sessionUpdate !== "retry_warning") return
  const { attempt, maxAttempts, delaySecs, capacity, modelId, cause } = update as Record<string, unknown>
  if (!optionalCount(attempt) || !optionalCount(maxAttempts) || !optionalCount(delaySecs)) return
  if (capacity !== undefined && typeof capacity !== "boolean" || modelId !== undefined && typeof modelId !== "string") return
  if (capacity) return "Kiro: the request to the model is delayed - Kiro reports high load."
  if (cause === "interrupted") return "Kiro: the connection to the model was interrupted - trying again."
  if (cause === "delayed") return "Kiro: the request to the model is delayed."
  const delay = delaySecs ? ` in ${delaySecs}s` : ""
  const count = attempt && maxAttempts && attempt <= maxAttempts ? ` (attempt ${attempt} of ${maxAttempts})` : ""
  return `Kiro: the request to the model failed - trying again${delay}${count}.`
}

// Matched as a whole: other messages can quote any text, such as a failed MCP server's own error.
const HIGH_LOAD = /^(?!MCP server ).+ is experiencing high load(?:\.| and has been rate limited\. Retrying may take longer; consider selecting another model\.|, rate limiting applied\. Consider switching models\.)$/
const DELAYED = /^(?!MCP server )(?:Your organization’s gateway is limiting requests\.|.+ Retrying in \d+ (?:second|minute)s?\.)$/s
const MAX_MESSAGE_CHARS = 1_000

/** Turn v3's message about a request to the model into the update v2 sends for it. `cause` is the SDK's own field. */
export function v3StallUpdate(method: string, params: Record<string, unknown>): SessionUpdate | undefined {
  const { message, level, sessionId } = params
  if (method !== "_kiro/system/notify" || typeof message !== "string" || message.length > MAX_MESSAGE_CHARS) return
  if (level !== undefined && typeof level !== "string" || sessionId !== undefined && typeof sessionId !== "string") return
  if (message === "The model response paused unexpectedly. Waiting for it to resume…")
    return { sessionUpdate: "stream_stall_notice", message }
  if (message === "The connection to the model was interrupted. Retrying…")
    return { sessionUpdate: "retry_warning", message, cause: "interrupted" }
  if (HIGH_LOAD.test(message)) return { sessionUpdate: "retry_warning", message, capacity: true }
  if (DELAYED.test(message)) return { sessionUpdate: "retry_warning", message, cause: "delayed" }
}

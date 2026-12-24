import type { SessionUpdate } from "./acp-client"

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
  const { attempt, maxAttempts, delaySecs, capacity, modelId } = update as Record<string, unknown>
  if (!optionalCount(attempt) || !optionalCount(maxAttempts) || !optionalCount(delaySecs)) return
  if (capacity !== undefined && typeof capacity !== "boolean" || modelId !== undefined && typeof modelId !== "string") return
  if (capacity) return "Kiro: the request to the model is delayed - Kiro reports high load."
  const delay = delaySecs ? ` in ${delaySecs}s` : ""
  const count = attempt && maxAttempts && attempt <= maxAttempts ? ` (attempt ${attempt} of ${maxAttempts})` : ""
  return `Kiro: the request to the model failed - trying again${delay}${count}.`
}

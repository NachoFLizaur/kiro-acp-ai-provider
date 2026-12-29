import { lstat, open } from "node:fs/promises"
import { constants } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { apiKeyStartTime, maskStartedKeys } from "./api-key"

// ---------------------------------------------------------------------------
// kiro-cli chat log hint reader
// ---------------------------------------------------------------------------
//
// kiro-cli writes its own diagnostics to `<tmpdir>/kiro-log/kiro-chat.log`
// (ERROR level only by default, ANSI-coloured). When a turn stalls, the most
// recent ERROR line written since the prompt started is the best available
// explanation - for example a `ModelOverloadedError` from the model backend
// that kiro-cli is silently retrying.
//
// Invariants of this module:
// - Read-only and best-effort. Every failure (missing file, permission error,
//   short read, malformed lines) resolves to `undefined`; the returned promise
//   never rejects and the function never throws synchronously.
// - Bounded work per call. Only the last `LOG_TAIL_BYTES` of the file are read,
//   regardless of file size. No watchers, polling, or timers are created.
// - No environment mutation. In particular kiro-cli's stdout logging switch is
//   never touched, so the log keeps flowing to the file this module reads.

/** Maximum length of a returned hint, including the truncation marker. */
export const STALL_HINT_MAX_CHARS = 160

/**
 * Bytes read from the end of the log per call. A single ERROR line with a
 * serialized request error is typically 500-1500 bytes; 64 KiB covers dozens
 * of such lines (a whole retry burst) while staying a trivial single read.
 */
const LOG_TAIL_BYTES = 64 * 1024

const TRUNCATION_MARKER = "..."
type LogTail = { text: string; truncatedHead: boolean }
const inFlight = new Map<string, Promise<LogTail | undefined>>()
const MAX_READS = 16

/**
 * ANSI escape sequences: CSI (`ESC [ ... final`), OSC (`ESC ] ... BEL|ST`) and
 * single-character `ESC x` controls.
 */
const ANSI_PATTERN = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g

/** Leading ISO-8601 UTC timestamp as written by kiro-cli's tracing layer. */
const TIMESTAMP_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z/

/** Display hint paired with the reason derived before display truncation. */
interface StallHintDetail {
  hint: string
  reason: string | undefined
}

/** Absolute path of the kiro-cli chat log for the current user. */
export function kiroChatLogPath(): string {
  const xdg = process.env.XDG_RUNTIME_DIR
  const logDir = process.platform === "linux" && xdg && isAbsolute(xdg) ? xdg : tmpdir()
  return join(logDir, "kiro-log", "kiro-chat.log")
}

const OVERLOAD_REASON_PATTERN = /Overload|Throttl|ServiceUnavailable|TooManyRequests|RateLimit/i

/** Whether a reason supports attributing the stall to overload rather than silence alone. */
export function isOverloadReason(reason: string): boolean {
  return OVERLOAD_REASON_PATTERN.test(reason)
}

/**
 * Return the newest ERROR line in the kiro-cli chat log whose timestamp is at
 * or after `sinceEpochMs`, ANSI-stripped, collapsed to one line and truncated
 * to `STALL_HINT_MAX_CHARS`. Resolves `undefined` when no such line exists or
 * the log cannot be read. Never rejects.
 *
 * @param sinceEpochMs Lower bound (inclusive) for the line timestamp, usually
 *   the wall-clock time the current prompt was sent.
 * @param logPath Log file to read. Defaults to `kiroChatLogPath()`.
 */
export async function readStallHint(
  sinceEpochMs: number,
  logPath: string = kiroChatLogPath(),
): Promise<string | undefined> {
  return (await readStallHintDetail(sinceEpochMs, logPath))?.hint
}

/**
 * Read the same newest ERROR line as `readStallHint`, with its short reason
 * derived from the full ANSI-stripped, whitespace-collapsed line before the
 * display hint is truncated. Resolves `undefined` when no qualifying line
 * exists or the log cannot be read. Never rejects.
 *
 * @param sinceEpochMs Lower bound (inclusive) for the line timestamp.
 * @param logPath Log file to read. Defaults to `kiroChatLogPath()`.
 * @param ownKey Key of the asking client, masked however many others have started since.
 * @since 3.3.0
 */
export async function readStallHintDetail(
  sinceEpochMs: number,
  logPath: string = kiroChatLogPath(),
  format: "text" | "jsonl" = "text",
  ownKey?: string,
): Promise<StallHintDetail | undefined> {
  try {
    const tail = await readSharedTail(logPath)
    if (tail === undefined) return undefined
    return format === "jsonl" ? pickJsonHintDetail(tail.text, tail.truncatedHead, sinceEpochMs, ownKey)
      : pickHintDetail(tail.text, tail.truncatedHead, sinceEpochMs, ownKey)
  } catch {
    return undefined
  }
}

async function readSharedTail(logPath: string): Promise<LogTail | undefined> {
  const key = resolve(logPath)
  let reading = inFlight.get(key)
  if (!reading) {
    if (inFlight.size >= MAX_READS) return undefined
    reading = readTail(key, LOG_TAIL_BYTES).catch(() => undefined).finally(() => { inFlight.delete(key) })
    inFlight.set(key, reading)
  }
  return reading
}

const REJECTED_KEY_V2 = /Failed to get governance config from API.* e=AccessDeniedError \[AccessDeniedException\]: Invalid token$/
const REJECTED_KEY_V3 = ["The bearer token included in the request is invalid.", '"error":"Invalid token"']

/**
 * Whether Kiro's log says that it rejected the key the client's process started with. Any doubt is `false`.
 * All v2 processes of the user share one log, so ask only when the model list is missing.
 */
export async function keyRejected(
  client: { getStallLog(): { path: string; format: "text" | "jsonl" } | undefined },
): Promise<boolean> {
  const since = apiKeyStartTime(client)
  const log = since === undefined ? undefined : client.getStallLog()
  const tail = log && await readSharedTail(log.path)
  if (since === undefined || !tail) return false
  // The last line may be unfinished, and the first one a fragment.
  return tail.text.split("\n").slice(tail.truncatedHead ? 1 : 0, -1).some(line => {
    // The same exception with another text means no access, not a bad key.
    if (!line.includes("AccessDeniedException")) return false
    if (log.format === "text") {
      const text = line.replace(ANSI_PATTERN, "").trimEnd()
      return REJECTED_KEY_V2.test(text) && (parseLeadingTimestamp(text) ?? 0) >= since
    }
    try {
      const { timestamp, message } = JSON.parse(line)
      return REJECTED_KEY_V3.some(text => message.includes(text)) && (parseLeadingTimestamp(timestamp) ?? 0) >= since
    } catch { return false }
  })
}

function pickJsonHintDetail(
  text: string,
  truncatedHead: boolean,
  sinceEpochMs: number,
  ownKey?: string,
): StallHintDetail | undefined {
  const lines = text.split(/\r?\n/)
  for (let i = lines.length - 1; i >= (truncatedHead ? 1 : 0); i--) {
    let entry: { timestamp?: unknown; level?: unknown; message?: unknown } | null
    try { entry = JSON.parse(lines[i]!) } catch { continue }
    if (!entry || typeof entry.level !== "string" || entry.level.toUpperCase() !== "ERROR" ||
      typeof entry.timestamp !== "string" || typeof entry.message !== "string") continue
    if (TIMESTAMP_PATTERN.exec(entry.timestamp)?.[0] !== entry.timestamp) continue
    const timestamp = parseLeadingTimestamp(entry.timestamp)
    if (timestamp === undefined || timestamp < sinceEpochMs) continue
    const normalized = maskStartedKeys(`${entry.timestamp} ERROR ${entry.message}`.replace(ANSI_PATTERN, "")
      .replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/\s+/g, " ").trim(), ownKey)
    return { hint: truncate(normalized, STALL_HINT_MAX_CHARS), reason: stallReason(normalized) }
  }
}

// Windows checks lstat before read-only open; all platforms check the descriptor before reading.
// Unix requires no-follow/nonblocking flags; unsupported flags or failed checks yield no hint.
async function readTail(
  path: string,
  maxBytes: number,
): Promise<{ text: string; truncatedHead: boolean } | undefined> {
  let flags = constants.O_RDONLY
  if (process.platform === "win32") {
    if (!(await lstat(path)).isFile()) return undefined
  } else {
    if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK) return undefined
    flags |= constants.O_NOFOLLOW | constants.O_NONBLOCK
  }
  const handle = await open(path, flags)
  try {
    const info = await handle.stat()
    if (!info.isFile()) return undefined
    const { size } = info
    if (size <= 0) return undefined
    const length = Math.min(size, maxBytes)
    const position = size - length
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, position)
    return {
      text: buffer.subarray(0, bytesRead).toString("utf8"),
      truncatedHead: position > 0,
    }
  } finally {
    await handle.close().catch(() => {})
  }
}

/**
 * Scan `text` from the last line backwards for the newest ERROR line at or
 * after `sinceEpochMs`. Pure: no I/O, never throws for any string input.
 */
export function pickHint(
  text: string,
  truncatedHead: boolean,
  sinceEpochMs: number,
): string | undefined {
  return pickHintDetail(text, truncatedHead, sinceEpochMs)?.hint
}

/** Select a line once so its display hint and full reason stay paired. */
function pickHintDetail(
  text: string,
  truncatedHead: boolean,
  sinceEpochMs: number,
  ownKey?: string,
): StallHintDetail | undefined {
  const lines = text.split(/\r?\n/)
  // The first line of a mid-file read is a fragment; never trust it.
  const firstIndex = truncatedHead ? 1 : 0

  // What follows the last line break is still being written and could end inside a key.
  for (let i = lines.length - 2; i >= firstIndex; i--) {
    const line = lines[i].replace(ANSI_PATTERN, "")
    if (!line.includes(" ERROR ")) continue

    const timestamp = parseLeadingTimestamp(line)
    if (timestamp === undefined || timestamp < sinceEpochMs) continue

    const normalized = maskStartedKeys(line.replace(/\s+/g, " ").trim(), ownKey)
    const reason = stallReason(normalized)
    return { hint: truncate(normalized, STALL_HINT_MAX_CHARS), reason }
  }

  return undefined
}

/** Epoch ms of the line's leading timestamp, or undefined when absent/invalid. */
function parseLeadingTimestamp(line: string): number | undefined {
  const match = TIMESTAMP_PATTERN.exec(line)
  if (!match) return undefined
  // Date.parse accepts at most millisecond precision portably; kiro-cli logs
  // microseconds, so the fraction is cut to three digits before parsing.
  const fraction = (match[2] ?? "").slice(0, 3).padEnd(3, "0")
  const parsed = Date.parse(`${match[1]}.${fraction}Z`)
  return Number.isNaN(parsed) ? undefined : parsed
}

function truncate(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value
  return value.slice(0, maxChars - TRUNCATION_MARKER.length) + TRUNCATION_MARKER
}

// ---------------------------------------------------------------------------
// Short reason derivation
// ---------------------------------------------------------------------------

const ERROR_SUFFIX = "Error"
const STALL_REASON_MAX_CHARS = 64

/** `kind: ModelOverloadedError` as serialized by kiro-cli's request errors. */
const KIND_TOKEN_PATTERN = /\bkind:\s*([A-Z][A-Za-z0-9]*)/

/** First error-kind-like word, e.g. `ConverseStreamError`. */
const ERROR_TOKEN_PATTERN = /\b([A-Z][A-Za-z0-9]*Error)\b/

/**
 * Derive a reason from `kind:` or the first error token, dropping a trailing `Error`.
 * Return `undefined` for absent, incomplete, empty, or over-64-character reasons.
 * @since 3.3.0
 */
export function stallReason(hint: string | undefined): string | undefined {
  if (typeof hint !== "string" || hint.length === 0) return undefined
  const match = KIND_TOKEN_PATTERN.exec(hint) ?? ERROR_TOKEN_PATTERN.exec(hint)
  if (!match) return undefined
  if (hint.startsWith(TRUNCATION_MARKER, match.index + match[0].length)) return undefined
  const token = match[1]
  const reason = token.endsWith(ERROR_SUFFIX) ? token.slice(0, -ERROR_SUFFIX.length) : token
  return reason.length > 0 && reason.length <= STALL_REASON_MAX_CHARS ? reason : undefined
}

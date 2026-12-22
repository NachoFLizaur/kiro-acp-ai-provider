import {
  closeSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
  readdirSync,
  renameSync,
  unlinkSync,
  existsSync
} from "node:fs"
import { createHash, randomBytes } from "node:crypto"
import { isAbsolute, join } from "node:path"
import { homedir } from "node:os"
import { openRegularFile } from "./private-filesystem"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PersistedSession {
  kiroSessionId: string
  lastUsed: number
  agentName?: string
  engine?: "v2" | "v3"
  supersededSessionId?: string
  cleared?: true
  clearPrefix?: string[]
  clearStart?: string
}

export interface ClearBoundary { prefix?: string[]; start?: string }

// ---------------------------------------------------------------------------
// XDG base path
// ---------------------------------------------------------------------------

/** Recheck XDG_DATA_HOME on each call so relative values cannot redirect storage into cwd. */
export function getXdgDataHome(): string {
  if (process.env.XDG_DATA_HOME && isAbsolute(process.env.XDG_DATA_HOME)) return process.env.XDG_DATA_HOME
  if (process.platform === "win32" && process.env.LOCALAPPDATA) return process.env.LOCALAPPDATA
  return join(homedir(), ".local", "share")
}

// ---------------------------------------------------------------------------
// Session file path
// ---------------------------------------------------------------------------

const APP_DIR = "kiro-acp-ai-provider"
const SESSION_TTL_MS = 24 * 60 * 60 * 1000

function hasFreshTimestamp(lastUsed: unknown): boolean {
  if (typeof lastUsed !== "number") return false
  const age = Date.now() - lastUsed
  return age >= 0 && age <= SESSION_TTL_MS
}

function getSessionDir(cwd: string): string {
  const cwdHash = createHash("md5").update(cwd).digest("hex").slice(0, 8)
  return join(getXdgDataHome(), APP_DIR, "sessions", cwdHash)
}

export function getSessionFilePath(cwd: string, affinityId?: string): string {
  const sanitized = affinityId ? affinityId.replace(/[^a-zA-Z0-9_-]/g, "_") : undefined
  const fileName = sanitized ? `${sanitized}.json` : "_default.json"
  return join(getSessionDir(cwd), fileName)
}

function readStored(path: string): string {
  const { fd } = openRegularFile(path, { owned: false })
  try { return readFileSync(fd, "utf8") } finally { closeSync(fd) }
}

// ---------------------------------------------------------------------------
// Persist / Load
// ---------------------------------------------------------------------------

/** Persist a session ID to disk (best-effort, failures silently ignored). */
export function persistSession(
  cwd: string,
  sessionId: string,
  affinityId?: string,
  agentName?: string,
  engine?: "v2" | "v3",
  supersededSessionId?: string
): void {
  try {
    const filePath = getSessionFilePath(cwd, affinityId)
    const dir = join(filePath, "..")
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const previous = engine === "v3" ? loadPersistedSession(cwd, affinityId) : null
    const retained = previous?.kiroSessionId === sessionId ? previous : undefined
    const data: PersistedSession = {
      kiroSessionId: sessionId,
      lastUsed: Date.now(),
      ...(agentName === undefined ? {} : { agentName }),
      ...(engine === undefined ? {} : { engine }),
      ...((supersededSessionId ?? retained?.supersededSessionId) === undefined
        ? {}
        : { supersededSessionId: supersededSessionId ?? retained?.supersededSessionId }),
      ...(retained?.cleared
        ? {
          cleared: true,
          ...(retained.clearPrefix ? { clearPrefix: retained.clearPrefix } : {}),
          ...(retained.clearStart ? { clearStart: retained.clearStart } : {})
        }
        : {}),
    }
    const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
    writeFileSync(tmpPath, JSON.stringify(data), { mode: 0o600 })
    renameSync(tmpPath, filePath)
  } catch {
    // Best-effort
  }
}

/** Check id and engine before rebinding so clear preserves newer or foreign mappings. */
export function replacePersistedSessions(
  cwd: string,
  previous: string,
  replacement: string,
  agentName: string | undefined,
  known: string[] = []
): string[] {
  const directory = getSessionDir(cwd), records = new Map<string, PersistedSession>()
  let names: string[] = []
  try { names = readdirSync(directory) } catch {}
  for (const name of names) {
    if (!/^[a-zA-Z0-9_-]+\.json$/.test(name)) continue
    try {
      const data = JSON.parse(readStored(join(directory, name))) as PersistedSession | null
      if (data?.kiroSessionId === previous && data.engine === "v3") records.set(name.slice(0, -5), data)
    } catch {}
  }
  for (const key of known) {
    if (!existsSync(getSessionFilePath(cwd, key)))
      records.set(key, { kiroSessionId: previous, lastUsed: Date.now(), engine: "v3", agentName })
  }
  const changed: string[] = []
  for (const [key, data] of records) {
    try {
      const path = getSessionFilePath(cwd, key)
      const current = loadPersistedSession(cwd, key)
      if (existsSync(path) && (current?.kiroSessionId !== previous || current.engine !== "v3")) continue
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      const { clearPrefix: _prefix, clearStart: _start, ...preserved } = data
      const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
      writeFileSync(
        temporary,
        JSON.stringify({
          ...preserved,
          kiroSessionId: replacement,
          lastUsed: Date.now(),
          engine: "v3",
          agentName,
          cleared: true, supersededSessionId: data.supersededSessionId ?? previous }), { mode: 0o600 })
      renameSync(temporary, path)
      persistPromptHashes(cwd, key, [])
      persistClearPrefix(cwd, key, replacement, {})
      changed.push(key)
    } catch {}
  }
  return changed
}

/** Check clear ownership before saving hashes so unrelated mappings stay untouched. */
export function persistClearPrefix(cwd: string, affinity: string, sessionId: string, boundary: ClearBoundary): void {
  const data = loadPersistedSession(cwd, affinity)
  const owned = data?.kiroSessionId === sessionId && data.engine === "v3"
  try {
    if (owned) {
      const path = getSessionFilePath(cwd, affinity),
        temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
      writeFileSync(
        temporary,
        JSON.stringify({ ...data, cleared: true, clearPrefix: boundary.prefix, clearStart: boundary.start }),
        { mode: 0o600 }
      )
      renameSync(temporary, path)
    }
    const path = getPromptHashesFilePath(cwd, affinity)
    let previous: PersistedPromptHashes | undefined
    try { previous = JSON.parse(readStored(path)) } catch {}
    if (!owned && !previous?.cleared) return
    const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
    writeFileSync(
      temporary,
      JSON.stringify({
        hashes: [],
        ...previous,
        lastUsed: Date.now(),
        cleared: true,
        clearPrefix: boundary.prefix,
        clearStart: boundary.start
      }),
      { mode: 0o600 }
    )
    renameSync(temporary, path)
  } catch {}
}

/** Read clear intent independently: neither native retirement nor session expiry may erase it. */
export function loadClearBoundary(cwd: string, affinity: string): ClearBoundary | undefined {
  try {
    const data = JSON.parse(readStored(getPromptHashesFilePath(cwd, affinity))) as PersistedPromptHashes
    if (data.cleared !== true) return
    return {
      prefix:
        Array.isArray(data.clearPrefix) &&
          data.clearPrefix.every(hash => typeof hash === "string" && /^[a-f0-9]{40}$/.test(hash))
          ? data.clearPrefix
          : undefined,
      start: typeof data.clearStart === "string" && /^[a-f0-9]{40}$/.test(data.clearStart) ? data.clearStart : undefined
    }
  } catch { return }
}

/**
 * Remove a persisted session mapping. Best-effort — silently ignores missing files.
 */
export function clearPersistedSession(cwd: string, affinityId?: string): void {
  const filePath = getSessionFilePath(cwd, affinityId)
  try {
    unlinkSync(filePath)
  } catch {
    // File doesn't exist or can't be removed — nothing to do
  }
}

interface PersistedPromptHashes {
  hashes: string[]
  lastUsed: number
  cleared?: true
  clearPrefix?: string[]
  clearStart?: string
  cancelledSession?: string
}

function getPromptHashesFilePath(cwd: string, affinityId: string): string {
  return getSessionFilePath(cwd, affinityId).replace(/\.json$/, ".prompt.json")
}

/** Persist restart-continuation fingerprints without storing message text. */
export function persistPromptHashes(
  cwd: string,
  affinityId: string,
  hashes: string[],
  cancelledSession?: string
): void {
  try {
    const filePath = getPromptHashesFilePath(cwd, affinityId)
    mkdirSync(join(filePath, ".."), { recursive: true, mode: 0o700 })
    const data: PersistedPromptHashes = { hashes, lastUsed: Date.now() }
    if (cancelledSession) data.cancelledSession = createHash("sha256").update(cancelledSession).digest("hex")
    // Preserve clear intent across fingerprint changes so expiry cannot restore old history.
    try {
      const previous = JSON.parse(readStored(filePath)) as PersistedPromptHashes
      if (previous.cleared)
        Object.assign(data, {
          cleared: true, clearPrefix: previous.clearPrefix, clearStart: previous.clearStart
        })
    } catch {}
    const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
    writeFileSync(tmpPath, JSON.stringify(data), { mode: 0o600 })
    renameSync(tmpPath, filePath)
  } catch {
    // Best-effort
  }
}

/** Check fresh hashes and ownership before trusting cancellation so changed proof refuses. */
export function loadPromptCancellation(cwd: string, affinityId: string, hashes: string[]): boolean {
  try {
    const data = JSON.parse(readStored(getPromptHashesFilePath(cwd, affinityId))) as PersistedPromptHashes
    const saved = loadPersistedSession(cwd, affinityId)
    return !!saved &&
      hasFreshTimestamp(data.lastUsed) &&
      Array.isArray(data.hashes) &&
      data.hashes.length === hashes.length &&
      data.hashes.every((hash, index) => hash === hashes[index]) &&
      data.cancelledSession === createHash("sha256").update(saved.kiroSessionId).digest("hex")
  } catch { return false }
}

/** Always reject disk timestamps outside the past 24 hours before restoration; return null. */
export function loadPromptHashes(cwd: string, affinityId: string): string[] | null {
  try {
    const data = JSON.parse(readStored(getPromptHashesFilePath(cwd, affinityId))) as PersistedPromptHashes
    if (!hasFreshTimestamp(data.lastUsed)) return null
    if (!Array.isArray(data.hashes) || !data.hashes.every((h) => typeof h === "string")) return null
    return data.hashes
  } catch {
    return null
  }
}

/** Always reject disk timestamps outside the past 24 hours before restoration; return null. */
export function loadPersistedSession(cwd: string, affinityId?: string): PersistedSession | null {
  try {
    const filePath = getSessionFilePath(cwd, affinityId)
    const raw = readStored(filePath)
    const data = JSON.parse(raw) as PersistedSession

    if (!hasFreshTimestamp(data.lastUsed)) return null
    if (!data.kiroSessionId || typeof data.kiroSessionId !== "string") return null

    return data
  } catch {
    return null
  }
}

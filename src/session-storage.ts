import { writeFileSync, readFileSync, mkdirSync, readdirSync, renameSync, unlinkSync } from "node:fs"
import { createHash, randomBytes } from "node:crypto"
import { join } from "node:path"
import { homedir } from "node:os"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PersistedSession {
  kiroSessionId: string
  lastUsed: number
  cleared?: true
  supersededSessionId?: string
}

// ---------------------------------------------------------------------------
// XDG base path
// ---------------------------------------------------------------------------

export function getXdgDataHome(): string {
  if (process.env.XDG_DATA_HOME) return process.env.XDG_DATA_HOME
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

// ---------------------------------------------------------------------------
// Persist / Load
// ---------------------------------------------------------------------------

/** Persist a session ID to disk (best-effort, failures silently ignored). */
export function persistSession(cwd: string, sessionId: string, affinityId?: string, cleared = false, supersededSessionId?: string): void {
  try {
    const filePath = getSessionFilePath(cwd, affinityId)
    const dir = join(filePath, "..")
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const previous = loadPersistedSession(cwd, affinityId)
    const superseded = supersededSessionId ?? (previous?.kiroSessionId === sessionId ? previous.supersededSessionId : undefined)
    const data: PersistedSession = {
      kiroSessionId: sessionId,
      lastUsed: Date.now(),
      ...(cleared ? { cleared: true } : {}),
      ...(superseded ? { supersededSessionId: superseded } : {}),
    }
    const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
    writeFileSync(tmpPath, JSON.stringify(data), { mode: 0o600 })
    renameSync(tmpPath, filePath)
  } catch {
    // Best-effort
  }
}

/** Rebind matching saved sessions after clear and reset their prompt hashes, best-effort. */
export function replacePersistedSessions(cwd: string, previous: string, replacement: string): void {
  let names: string[]
  try { names = readdirSync(getSessionDir(cwd)) } catch { return }
  for (const name of names) {
    if (!name.endsWith(".json") || name.endsWith(".prompt.json")) continue
    try {
      const filePath = join(getSessionDir(cwd), name)
      const data = JSON.parse(readFileSync(filePath, "utf8")) as PersistedSession | null
      if (data?.kiroSessionId !== previous) continue
      const temporary = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
      writeFileSync(temporary, JSON.stringify({ kiroSessionId: replacement, lastUsed: Date.now(), cleared: true,
        supersededSessionId: data.supersededSessionId ?? previous }), { mode: 0o600 })
      renameSync(temporary, filePath)
      persistPromptHashes(cwd, name.slice(0, -5), [])
    } catch {}
  }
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
}

function getPromptHashesFilePath(cwd: string, affinityId: string): string {
  return getSessionFilePath(cwd, affinityId).replace(/\.json$/, ".prompt.json")
}

/** Persist restart-continuation fingerprints without storing message text. */
export function persistPromptHashes(cwd: string, affinityId: string, hashes: string[]): void {
  try {
    const filePath = getPromptHashesFilePath(cwd, affinityId)
    mkdirSync(join(filePath, ".."), { recursive: true, mode: 0o700 })
    const data: PersistedPromptHashes = { hashes, lastUsed: Date.now() }
    const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
    writeFileSync(tmpPath, JSON.stringify(data), { mode: 0o600 })
    renameSync(tmpPath, filePath)
  } catch {
    // Best-effort
  }
}

/** Always reject disk timestamps outside the past 24 hours before restoration; return null. */
export function loadPromptHashes(cwd: string, affinityId: string): string[] | null {
  try {
    const data = JSON.parse(readFileSync(getPromptHashesFilePath(cwd, affinityId), "utf-8")) as PersistedPromptHashes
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
    const raw = readFileSync(filePath, "utf-8")
    const data = JSON.parse(raw) as PersistedSession

    if (!hasFreshTimestamp(data.lastUsed)) return null
    if (!data.kiroSessionId || typeof data.kiroSessionId !== "string") return null

    return data
  } catch {
    return null
  }
}

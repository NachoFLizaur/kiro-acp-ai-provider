import {
  closeSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
  lstatSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  existsSync
} from "node:fs"
import { createHash, randomBytes } from "node:crypto"
import { basename, isAbsolute, join } from "node:path"
import { homedir } from "node:os"
import { openRegularFile } from "./private-filesystem"
import type { SeenHistory } from "./seen-history"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PersistedSession {
  kiroSessionId: string
  lastUsed: number
  affinityId?: string | null
  agentName?: string
  engine?: "v2" | "v3"
  supersededSessionId?: string
  cleared?: true
  clearPrefix?: string[]
  clearStart?: string
  seen?: SeenHistory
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
// Leaves room for the suffixes of temporary files within 255 characters.
const MAX_PLAIN_ID_CHARS = 220

function hasFreshTimestamp(lastUsed: unknown): boolean {
  if (typeof lastUsed !== "number") return false
  const age = Date.now() - lastUsed
  return age >= 0 && age <= SESSION_TTL_MS
}

export function getSessionDir(cwd: string): string {
  const cwdHash = createHash("md5").update(cwd).digest("hex").slice(0, 8)
  return join(getXdgDataHome(), APP_DIR, "sessions", cwdHash)
}

/** Plain ids keep their own name; "~" separates every other id from plain ids and "_default". */
export function getSessionFilePath(cwd: string, affinityId?: string): string {
  const directory = getSessionDir(cwd)
  if (!affinityId) return join(directory, "_default.json")
  const readable = affinityId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64)
  const hash = createHash("sha256").update(affinityId).digest("hex").slice(0, 32)
  const unique = join(directory, `${readable}~${hash}.json`)
  if (!/^[a-zA-Z0-9_-]+$/.test(affinityId) || affinityId.toLowerCase() === "_default") return unique
  const plain = join(directory, `${affinityId}.json`)
  if (affinityId.length > MAX_PLAIN_ID_CHARS && ![plain, promptHashesPath(plain)].some(existsSync)) return unique
  return existsSync(unique) || existsSync(promptHashesPath(unique)) ||
    [plain, promptHashesPath(plain)].some(path => storedName(path) !== basename(path))
    ? unique
    : plain
}

function sessionHash(sessionId: string): string { return createHash("sha256").update(sessionId).digest("hex") }

function promptHashesPath(sessionPath: string): string { return sessionPath.replace(/\.json$/, ".prompt.json") }

// A case-insensitive file system can hold another id's file at this path.
function storedName(path: string): string {
  try { return basename(realpathSync.native(path)) } catch { return basename(path) }
}

// Only a recent file of this user can still restore its session; no other may block clear for ever.
function mayRestore(path: string): boolean {
  try {
    const info = lstatSync(path)
    return info.isFile() && hasFreshTimestamp(Math.floor(info.mtimeMs)) &&
      (process.platform === "win32" || info.uid === process.getuid!())
  } catch { return false }
}

// Records without an owner predate hashed names, where "_" could stand for any character.
function ownsRecord(data: { affinityId?: unknown } | null, affinityId?: string): boolean {
  if (!data) return false
  if (data.affinityId !== undefined) return data.affinityId === (affinityId || null)
  return !!affinityId && /^(?:[a-z]+_[a-zA-Z0-9]{20,}|[a-zA-Z0-9-]+)$/.test(affinityId)
}

/** Short, because a record's own name can take almost the whole length a file system allows. */
function temporaryPath(path: string): string { return join(path, "..", `${randomBytes(12).toString("hex")}.tmp`) }

/** Put a file back as it was before a change that failed; without `text` it did not exist. */
function restoreStored(path: string, text: string | undefined): void {
  try {
    if (text === undefined) return unlinkSync(path)
    const temporary = temporaryPath(path)
    writeFileSync(temporary, text, { mode: 0o600 })
    renameSync(temporary, path)
  } catch {}
}

export function readStored(path: string): string {
  const { fd } = openRegularFile(path)
  try { return readFileSync(fd, "utf8") } finally { closeSync(fd) }
}

function readSessionRecord(path: string): PersistedSession {
  const data = JSON.parse(readStored(path)) as PersistedSession | null
  if (typeof data?.kiroSessionId !== "string") throw new Error(`${path}: not a session record`)
  return data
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
    const { kiroSessionId, seen } = previous ?? loadPersistedSession(cwd, affinityId) ?? {}
    const data: PersistedSession = {
      kiroSessionId: sessionId,
      lastUsed: Date.now(),
      affinityId: affinityId || null,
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
      ...(seen && kiroSessionId === sessionId ? { seen } : {}),
    }
    const tmpPath = temporaryPath(filePath)
    writeFileSync(tmpPath, JSON.stringify(data), { mode: 0o600 })
    renameSync(tmpPath, filePath)
  } catch {
    // Best-effort
  }
}

/** Save what a session was given, only while the conversation still uses it; its last use stays unchanged. */
export function persistSeen(cwd: string, affinityId: string, sessionId: string, seen: SeenHistory | undefined): void {
  try {
    const data = loadPersistedSession(cwd, affinityId)
    if (data?.kiroSessionId !== sessionId) return
    const path = getSessionFilePath(cwd, affinityId), temporary = temporaryPath(path)
    writeFileSync(temporary, JSON.stringify({ ...data, seen }), { mode: 0o600 })
    renameSync(temporary, path)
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
  known: string[] = [],
  failed: string[] = []
): string[] {
  const directory = getSessionDir(cwd), records = new Map<string, PersistedSession>(), damaged = new Set<string>()
  let names: string[] = []
  try { names = readdirSync(directory) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") failed.push(directory) }
  for (const name of names) {
    if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_~-]*\.json$/.test(name)) continue
    try {
      const data = readSessionRecord(join(directory, name))
      const key = data.affinityId ?? name.slice(0, -5)
      if (data.kiroSessionId === previous && data.engine === "v3" && ownsRecord(data, key)) records.set(key, data)
    } catch { if (mayRestore(join(directory, name))) damaged.add(name) }
  }
  for (const key of known) {
    const path = getSessionFilePath(cwd, key)
    if (!existsSync(path)) records.set(key, { kiroSessionId: previous, lastUsed: Date.now(), engine: "v3", agentName })
    else try { readSessionRecord(path) } catch { failed.push(key); damaged.delete(basename(path)) }
  }
  failed.push(...[...damaged].map(name => name.slice(0, -5)))
  const changed: string[] = []
  for (const [key, data] of records) {
    try {
      const path = getSessionFilePath(cwd, key)
      const saved = existsSync(path) ? readStored(path) : undefined, promptPath = promptHashesPath(path)
      const prompts = existsSync(promptPath) ? readStored(promptPath) : undefined
      const stored = saved === undefined ? null : JSON.parse(saved) as PersistedSession | null
      const current = ownsRecord(stored, key) ? stored : null
      if (existsSync(path) && (current?.kiroSessionId !== previous || current.engine !== "v3")) continue
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      const { clearPrefix: _prefix, clearStart: _start, seen: _seen, ...preserved } = data
      const temporary = temporaryPath(path)
      writeFileSync(
        temporary,
        JSON.stringify({
          ...preserved,
          affinityId: key,
          kiroSessionId: replacement,
          lastUsed: Date.now(),
          engine: "v3",
          agentName,
          cleared: true, supersededSessionId: data.supersededSessionId ?? previous }), { mode: 0o600 })
      renameSync(temporary, path)
      if (
        !persistPromptHashes(cwd, key, []) ||
        !persistClearPrefix(cwd, key, replacement, {}, [previous, data.supersededSessionId ?? previous])
      ) {
        restoreStored(path, saved)
        restoreStored(promptPath, prompts)
        throw new Error("The clear marker was not saved")
      }
      changed.push(key)
    } catch { failed.push(key) }
  }
  // A clear that moved nothing is given up as a whole, so an explicit id stays where it was.
  if (!failed.length || changed.length)
    failed.push(...rebindReplacements(cwd, previous, replacement, agentName, !records.size))
  return changed
}

/** No conversation record starts with "~", so an explicit id cannot collide with an affinity. */
function getReplacementPath(cwd: string, explicit: string): string {
  return join(getSessionDir(cwd), `~${sessionHash(explicit).slice(0, 32)}.json`)
}

/** Save the session that replaced an explicit id for calls without an affinity; false when it was not saved. */
export function persistReplacement(
  cwd: string,
  explicit: string,
  record: Omit<PersistedSession, "lastUsed" | "affinityId" | "supersededSessionId">
): boolean {
  try {
    const path = getReplacementPath(cwd, explicit)
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 })
    const temporary = temporaryPath(path)
    const data: PersistedSession = { ...record, lastUsed: Date.now(), affinityId: null, supersededSessionId: explicit }
    writeFileSync(temporary, JSON.stringify(data), { mode: 0o600 })
    renameSync(temporary, path)
    return true
  } catch { return false }
}

/** The replacement does not expire: the explicit session would come back without the newer messages. */
export function loadReplacement(cwd: string, explicit: string): PersistedSession | null {
  try {
    const data = JSON.parse(readStored(getReplacementPath(cwd, explicit))) as PersistedSession | null
    return data?.supersededSessionId === explicit && data.kiroSessionId && typeof data.kiroSessionId === "string"
      ? data : null
  } catch { return null }
}

/**
 * Point explicit ids at the session that a clear created and return those that still name the old one.
 * With `unsaved` nothing names it yet: it may be an explicit id itself, so it gets the first record.
 */
function rebindReplacements(
  cwd: string,
  previous: string,
  replacement: string,
  agentName: string | undefined,
  unsaved: boolean
): string[] {
  const explicit = new Set<string>()
  let names: string[] = []
  try { names = readdirSync(getSessionDir(cwd)) } catch {}
  for (const name of names) {
    if (!/^~[a-f0-9]{32}\.json$/.test(name)) continue
    try {
      const data = JSON.parse(readStored(join(getSessionDir(cwd), name))) as PersistedSession | null
      const id = data?.supersededSessionId
      if (data?.kiroSessionId === previous && data.engine === "v3" && id && name === basename(getReplacementPath(cwd, id)))
        explicit.add(id)
    } catch {}
  }
  if (!explicit.size && unsaved) explicit.add(previous)
  return [...explicit].filter(id => {
    const current = loadReplacement(cwd, id)
    if (current && current.kiroSessionId !== previous) return false
    return !persistReplacement(cwd, id, { kiroSessionId: replacement, agentName, engine: "v3", cleared: true })
  })
}

/** Check clear ownership before saving hashes so unrelated mappings stay untouched; false when no marker was saved. */
export function persistClearPrefix(
  cwd: string,
  affinity: string,
  sessionId: string,
  boundary: ClearBoundary,
  replaced: string[] = []
): boolean {
  const data = loadPersistedSession(cwd, affinity)
  const owned = data?.kiroSessionId === sessionId && data.engine === "v3"
  try {
    if (owned) {
      const path = getSessionFilePath(cwd, affinity),
        temporary = temporaryPath(path)
      writeFileSync(
        temporary,
        JSON.stringify({
          ...data, affinityId: affinity, cleared: true, clearPrefix: boundary.prefix, clearStart: boundary.start
        }),
        { mode: 0o600 }
      )
      renameSync(temporary, path)
    }
    const path = getPromptHashesFilePath(cwd, affinity)
    const previous = loadPromptRecord(cwd, affinity)
    if (!owned && !previous?.cleared) return false
    const temporary = temporaryPath(path)
    writeFileSync(
      temporary,
      JSON.stringify({
        hashes: [],
        ...previous,
        affinityId: affinity,
        // The boundary does not expire, and saving it must not renew evidence that does.
        lastUsed: previous?.lastUsed ?? Date.now(),
        cleared: true,
        clearPrefix: boundary.prefix,
        clearStart: boundary.start,
        clearOwners: owned
          ? [sessionId, data.supersededSessionId].filter(id => id !== undefined).map(sessionHash)
          : previous?.clearOwners,
        clearReplaced: [...new Set([...clearedIds(previous), ...replaced.map(sessionHash)])].slice(-32)
      }),
      { mode: 0o600 }
    )
    renameSync(temporary, path)
    return true
  } catch { return false }
}

/** Read clear intent independently: neither native retirement nor session expiry may erase it.
 * An explicit session needs proof that the clear was its own or that of a session replacing it. */
export function loadClearBoundary(cwd: string, affinity: string, explicit?: string): ClearBoundary | undefined {
  try {
    const data = loadPromptRecord(cwd, affinity)
    if (data?.cleared !== true) return
    if (explicit !== undefined && !(Array.isArray(data.clearOwners) && data.clearOwners.includes(sessionHash(explicit))))
      return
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

function clearedIds(record: PersistedPromptHashes | undefined): string[] {
  return record?.cleared && Array.isArray(record.clearReplaced) ? record.clearReplaced : []
}

/** True only when a saved clear names this session as one it replaced, however old the clear is. */
export function replacedByClear(cwd: string, affinityId: string, sessionId: string): boolean {
  return clearedIds(loadPromptRecord(cwd, affinityId)).includes(sessionHash(sessionId))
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
  affinityId?: string
  cleared?: true
  clearPrefix?: string[]
  clearStart?: string
  clearOwners?: string[]
  clearReplaced?: string[]
  cancelledSession?: string
  hostSessionId?: string
}

function getPromptHashesFilePath(cwd: string, affinityId: string): string {
  return promptHashesPath(getSessionFilePath(cwd, affinityId))
}

function loadPromptRecord(cwd: string, affinityId: string): PersistedPromptHashes | undefined {
  try {
    const data = JSON.parse(readStored(getPromptHashesFilePath(cwd, affinityId))) as PersistedPromptHashes
    return ownsRecord(data, affinityId) ? data : undefined
  } catch { return undefined }
}

/** Persist restart-continuation fingerprints without storing message text; false when they were not saved. */
export function persistPromptHashes(
  cwd: string,
  affinityId: string,
  hashes: string[],
  cancelledSession?: string
): boolean {
  try {
    const filePath = getPromptHashesFilePath(cwd, affinityId)
    mkdirSync(join(filePath, ".."), { recursive: true, mode: 0o700 })
    const data: PersistedPromptHashes = { hashes, lastUsed: Date.now(), affinityId }
    if (cancelledSession) data.cancelledSession = sessionHash(cancelledSession)
    // Preserve clear intent across fingerprint changes so expiry cannot restore old history.
    const previous = loadPromptRecord(cwd, affinityId)
    data.hostSessionId = previous?.hostSessionId
    if (previous?.cleared)
      Object.assign(data, {
        cleared: true, clearPrefix: previous.clearPrefix, clearStart: previous.clearStart,
        clearOwners: previous.clearOwners, clearReplaced: previous.clearReplaced
      })
    const tmpPath = temporaryPath(filePath)
    writeFileSync(tmpPath, JSON.stringify(data), { mode: 0o600 })
    renameSync(tmpPath, filePath)
    return true
  } catch { return false }
}

/**
 * The host session that a conversation belongs to: the first one that asks, and without expiry. What an older
 * version saved names no owner, so it belongs to the host session with the id of the affinity.
 */
export function claimConversation(cwd: string, affinityId: string, host: string): string {
  const record = loadPromptRecord(cwd, affinityId)
  if (record?.hostSessionId) return record.hostSessionId
  const hasRecord = (key: string) => !!(loadPromptRecord(cwd, key) || loadPersistedSession(cwd, key))
  const known = !!record || hasRecord(affinityId), fork = `${affinityId}\0${host}`
  // A fork with records of its own keeps its key when its source was deleted.
  if (!known && (hasRecord(fork) || hasRecord(`${fork}:ephemeral`))) return affinityId
  const hostSessionId = known ? affinityId : host
  try {
    const path = getPromptHashesFilePath(cwd, affinityId), temporary = temporaryPath(path)
    mkdirSync(getSessionDir(cwd), { recursive: true, mode: 0o700 })
    writeFileSync(temporary, JSON.stringify({ hashes: [], lastUsed: 0, affinityId, ...record, hostSessionId }), { mode: 0o600 })
    renameSync(temporary, path)
  } catch {}
  return hostSessionId
}

/** Check fresh hashes and ownership before trusting cancellation so changed proof refuses. */
export function loadPromptCancellation(cwd: string, affinityId: string, hashes: string[]): boolean {
  try {
    const data = loadPromptRecord(cwd, affinityId)
    const saved = loadPersistedSession(cwd, affinityId)
    return !!saved && !!data &&
      hasFreshTimestamp(data.lastUsed) &&
      Array.isArray(data.hashes) &&
      data.hashes.length === hashes.length &&
      data.hashes.every((hash, index) => hash === hashes[index]) &&
      data.cancelledSession === sessionHash(saved.kiroSessionId)
  } catch { return false }
}

/** Always reject disk timestamps outside the past 24 hours before restoration; return null. */
export function loadPromptHashes(cwd: string, affinityId: string): string[] | null {
  try {
    const data = loadPromptRecord(cwd, affinityId)
    if (!data || !hasFreshTimestamp(data.lastUsed)) return null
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

    if (!ownsRecord(data, affinityId) || !hasFreshTimestamp(data.lastUsed)) return null
    if (!data.kiroSessionId || typeof data.kiroSessionId !== "string") return null

    return data
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Sessions created for a chat of the host: one file each, which is only created, renamed and removed
// ---------------------------------------------------------------------------

export interface OwnedSession {
  id: string
  engine: "v2" | "v3"
  host: string
  /** The affinity key it was saved under; a session beside a turn has none. */
  key?: string
  /** The Kiro home that has the session. */
  store: string
}

const OWNED = ".owned.json", DELETED = ".deleted.json", SESSION_ID = /^\w[\w-]*$/
/** Ids that the host resumed itself, and whether no file is left that records them for a chat. */
const explicitIds = new Map<string, boolean>()
/** Chats with a session that could not be recorded. */
const unrecorded = new Set<string>()

const shortHash = (text: string): string => sessionHash(text).slice(0, 32)
const ownedName = (host: string, id: string, suffix: string): string => `~${shortHash(host)}.${shortHash(id)}${suffix}`

/** Change every matching file in all workspaces; false when one may have been missed. */
function changeOwned(matches: (name: string) => boolean, change: (path: string) => void): boolean {
  const root = join(getSessionDir(""), "..")
  let complete = true
  const attempt = <T>(run: () => T): T | undefined => {
    try { return run() } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) complete = false
    }
  }
  for (const directory of attempt(() => readdirSync(root)) ?? [])
    for (const name of attempt(() => readdirSync(join(root, directory))) ?? [])
      if (matches(name)) attempt(() => change(join(root, directory, name)))
  return complete
}

/** Record a session that was created for a chat; one that is not recorded is never deleted. */
export function recordOwnedSession(cwd: string, session: OwnedSession, deleted = false): void {
  if (explicitIds.has(session.id)) return
  try {
    if (!SESSION_ID.test(session.id)) throw new Error("Unusual session id")
    const path = join(getSessionDir(cwd), ownedName(session.host, session.id, deleted ? DELETED : OWNED))
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 })
    const temporary = temporaryPath(path)
    writeFileSync(temporary, JSON.stringify(session), { mode: 0o600 })
    renameSync(temporary, path)
  } catch { unrecorded.add(session.host) }
}

export function isOwnedSession(cwd: string, host: string, id: string): boolean {
  return existsSync(join(getSessionDir(cwd), ownedName(host, id, OWNED)))
}

/** Read a record; undefined when its content does not fit its name. */
export function readOwnedSession(cwd: string, name: string): OwnedSession | undefined {
  try {
    const data = JSON.parse(readStored(join(getSessionDir(cwd), name))) as OwnedSession
    const { id, host, engine, key } = data
    return SESSION_ID.test(id) && (engine === "v2" || engine === "v3") && typeof (key ?? "") === "string" &&
      [OWNED, DELETED].some(suffix => name === ownedName(host, id, suffix)) ? data : undefined
  } catch { return undefined }
}

/** The session that a clear creates belongs to the chat of the one it replaces. */
export function recordOwnedReplacement(cwd: string, previous: string, replacement: string): void {
  let names: string[] = []
  try { names = readdirSync(getSessionDir(cwd)) } catch {}
  for (const name of names) {
    const session = name.includes(`.${shortHash(previous)}.`) ? readOwnedSession(cwd, name) : undefined
    if (session) recordOwnedSession(cwd, { ...session, id: replacement })
  }
}

/** Mark the sessions of a chat in every workspace; false when one could not be marked or was never recorded. */
export function markDeletedChat(host: string): boolean {
  return changeOwned(name => name.startsWith(`~${shortHash(host)}.`) && name.endsWith(OWNED),
    path => renameSync(path, path.slice(0, -OWNED.length) + DELETED)) && !unrecorded.has(host)
}

/** Mark one session and return the name of its record; undefined when it is not recorded. */
export function markDeletedSession(cwd: string, host: string, id: string): string | undefined {
  const name = ownedName(host, id, DELETED), directory = getSessionDir(cwd)
  try { renameSync(join(directory, ownedName(host, id, OWNED)), join(directory, name)); return name } catch { return undefined }
}

/** The records in a workspace that are marked, of one chat or of all. */
export function markedSessions(cwd: string, host?: string): string[] {
  const start = host === undefined ? "~" : `~${shortHash(host)}.`
  try { return readdirSync(getSessionDir(cwd)).filter(name => name.startsWith(start) && name.endsWith(DELETED)) }
  catch { return [] }
}

/** Leave a session to the host for good, in whatever workspace it was recorded. */
export function disownSession(id: string): void {
  if (explicitIds.get(id)) return
  explicitIds.set(id, false)
  explicitIds.set(id, changeOwned(name => name.includes(`.${shortHash(id)}.`), unlinkSync))
}

export function isExplicitSession(id: string): boolean { return explicitIds.has(id) }

/** Remove what was saved for a deleted chat under a key, unless it names another host session or, with `id`, another session. */
export function removeConversationRecords(cwd: string, host: string, key: string, id?: string): void {
  const owner = (key: string) => loadPromptRecord(cwd, key)?.hostSessionId
  if ((owner(key) ?? owner(key.replace(/:ephemeral$/, "")) ?? host) !== host) return
  const path = getSessionFilePath(cwd, key)
  const read = (file: string): PersistedSession | undefined => { try { return JSON.parse(readStored(file)) } catch { return } }
  if (id !== undefined && read(path)?.kiroSessionId !== id) return
  for (const file of [path, promptHashesPath(path)]) {
    const record = read(file)
    try { if (!record || ownsRecord(record, key)) unlinkSync(file) } catch {}
  }
}

/** Remove what was saved for a deleted chat under its own id and these keys. */
export function removeChatRecords(cwd: string, host: string, keys: string[]): void {
  const own = loadPromptRecord(cwd, host)?.hostSessionId === host ? [host, `${host}:ephemeral`] : []
  for (const key of new Set([...keys, ...own])) removeConversationRecords(cwd, host, key)
}

/** Forget clear intent recorded for a session the caller has explicitly replaced. */
export function dropClearBoundary(cwd: string, affinityId: string): void {
  try {
    const path = getPromptHashesFilePath(cwd, affinityId), record = loadPromptRecord(cwd, affinityId)
    if (!record?.cleared) return
    const {
      cleared: _cleared, clearPrefix: _prefix, clearStart: _start, clearOwners: _owners, clearReplaced: _replaced, ...rest
    } = record
    const temporary = temporaryPath(path)
    writeFileSync(temporary, JSON.stringify(rest), { mode: 0o600 })
    renameSync(temporary, path)
  } catch {}
}

import { KiroACPConnectionError, KiroACPError, KiroModeError } from "./acp-errors"
import { clearPersistedSession, loadPersistedSession, type ClearBoundary } from "./session-storage"
import type { ACPSession } from "./acp-client"
import type { IPCServer } from "./ipc-server"
import { V3_FORGOTTEN_SESSION_LIMIT, type V3SessionRegistry } from "./v3-session-registry"

interface RetirementOwner {
  cwd: string
  enabled(): boolean
  registry: V3SessionRegistry
  ipc(): IPCServer | null
  bridgePath(sessionId: string): string | undefined
  hasPrompt(sessionId: string): boolean
  running(): boolean
  /** Whether the running Kiro said that it can delete sessions. */
  deletes(): boolean
  request(method: string, params: { sessionId: string }): Promise<unknown>
  notify(method: string, params: { sessionId: string }): void
  reject(sessionId: string, error: Error): void
  forget(sessionId: string): void
  removeTools(path: string): void
}

const owners = new WeakMap<object, RetirementOwner>()
const mappings = new WeakMap<object, Map<string, Set<string>>>()
type RetirementListener = (sessionId: string, keepTurn: boolean) => void
const listeners = new WeakMap<object, Set<WeakRef<RetirementListener>>>()
const closing = new WeakMap<object, Map<string, Promise<void>>>()

interface Refusal {
  /** The session that stands in for the refused one in calls without an affinity. */
  replacement?: string
  /** Known from a saved record only: conversations with an affinity may still try the explicit session. */
  saved?: boolean
  /** The clear that the replaced sessions had. */
  cleared?: ClearBoundary
}

const refusals = new WeakMap<object, Map<string, Refusal>>()

const loads = new WeakMap<object, Map<string, SessionLoad>>()

export interface SessionLoad { path?: string; session: Promise<ACPSession> }

/** Share one native load per session so a cancelled caller leaves it usable for the next request. */
export function shareSessionLoad(
  owner: object,
  sessionId: string,
  path: string | undefined,
  load: () => Promise<ACPSession>
): SessionLoad {
  const pending = loads.get(owner) ?? new Map<string, SessionLoad>()
  const active = pending.get(sessionId)
  if (active) return active
  const started = { path, session: load() }
  pending.set(sessionId, started); loads.set(owner, pending)
  const settled = () => { pending.delete(sessionId) }
  started.session.then(settled, settled)
  return started
}

/** Remember a refused explicit id, and the session that replaced it for calls without an affinity. */
export function rememberRefusal(owner: object, sessionId: string, refusal: Refusal = {}): void {
  const refused = refusals.get(owner) ?? new Map<string, Refusal>()
  refused.set(sessionId, refusal); refusals.set(owner, refused)
}

export function refusedSession(owner: object, sessionId: string): Refusal | undefined {
  return refusals.get(owner)?.get(sessionId)
}

function notifyRetirement(owner: object, sessionId: string, keepTurn: boolean): void {
  for (const reference of [...listeners.get(owner) ?? []]) {
    const listener = reference.deref()
    if (!listener) { listeners.get(owner)?.delete(reference); continue }
    try { listener(sessionId, keepTurn) } catch {}
  }
}

/** Install transport/cache operations without exposing the client's private registry. */
export function registerRetirementOwner(owner: object, operations: RetirementOwner): void {
  owners.set(owner, operations)
}

/** Track saved affinities so retirement clears only mappings still owned by that session. */
export function rememberSessionMapping(owner: object, sessionId: string, affinityId: string): void {
  const sessions = mappings.get(owner) ?? new Map<string, Set<string>>()
  for (const [id, affinities] of sessions) {
    affinities.delete(affinityId)
    if (!affinities.size) sessions.delete(id)
  }
  const affinities = sessions.get(sessionId) ?? new Set<string>()
  affinities.add(affinityId); sessions.set(sessionId, affinities); mappings.set(owner, sessions)
}

/** Retain bounded mapping hints so clear can restore missing rows without a live model. */
export function sessionMappingKeys(owner: object, sessionId: string): string[] {
  return [...mappings.get(owner)?.get(sessionId) ?? []]
}

/** Notify before rejected requests resume so retirement cannot race recovery decisions. */
export function observeSessionRetirement(
  owner: object,
  listener: (sessionId: string, keepTurn: boolean) => void
): () => void {
  const set = listeners.get(owner) ?? new Set<WeakRef<RetirementListener>>()
  for (const reference of set) if (!reference.deref()) set.delete(reference)
  const reference = new WeakRef(listener)
  set.add(reference); listeners.set(owner, set)
  return () => { set.delete(reference) }
}

/** Read the client's own prompts, since every model on a client shares its native sessions. */
export function sessionPrompting(owner: object, sessionId: string): boolean {
  return owners.get(owner)?.hasPrompt(sessionId) === true
}

/** Whether a session is being opened or closed, or has a tool call that waits for the host. */
export function sessionChanging(owner: object, sessionId: string): boolean {
  const context = owners.get(owner), entry = context?.registry.get(sessionId), path = context?.bridgePath(sessionId)
  return !!entry && entry.status.kind !== "ready" || !!path && context?.ipc()?.hasPendingLane?.(path) === true
}

/** The request that deletes a session for good, while this client runs a Kiro that offers it. */
export function sessionDeletion(owner: object): ((sessionId: string) => Promise<unknown>) | undefined {
  const context = owners.get(owner)
  if (context?.enabled() && context.running() && context.deletes())
    return sessionId => context.request("session/delete", { sessionId })
}

/** Check cached retirement before load so forgotten sessions cannot be reused natively. */
export function sessionSuperseded(owner: object, sessionId: string): boolean {
  return owners.get(owner)?.registry.isForgotten(sessionId) === true
}

/** Check usability and session-loss errors before retry so unrelated errors cannot replay. */
export function sessionNeedsRecovery(owner: object, sessionId: string, error: unknown): boolean {
  const context = owners.get(owner)
  if (!context?.enabled()) return false
  if (
    error instanceof KiroACPError &&
    ["session-closed", "session-cleared"].includes((error.data as { reason?: string } | undefined)?.reason ?? "")
  )
    return false
  if (
    !context.running() ||
    !context.registry.isReady(sessionId) ||
    error instanceof KiroACPConnectionError ||
    error instanceof KiroModeError
  )
    return true
  if (!(error instanceof KiroACPError)) return false
  const type = (error.data as { errorType?: unknown } | undefined)?.errorType
  return type === "SessionHeldElsewhereError" || type === "SessionNotFoundError" ||
    error.code === -32000 && error.message.includes(sessionId) && /not found/i.test(error.message)
}

/** Close a loaded session but keep its id and saved state: Kiro ignores a new bridge until it is closed. */
export async function unloadSession(owner: object, sessionId: string): Promise<void> {
  const context = owners.get(owner), entry = context?.registry.get(sessionId)
  if (!context?.enabled() || !entry || !context.registry.close(sessionId)) return
  try { await context.request("session/close", { sessionId }) } catch (error) {
    // A stopped or crashed process holds the session no longer, so the next one can load it.
    if (context.running()) await retireSession(owner, sessionId)
    else context.registry.release(entry)
    throw error
  }
  context.registry.release(entry)
}

/** Forget even after native close fails so replacement cannot reuse a retired v3 session. */
export async function retireSession(
  owner: object,
  sessionId: string,
  options: { affinityId?: string; keepTurn?: boolean; probe?: boolean; error?: Error } = {}
): Promise<void> {
  const context = owners.get(owner)
  if (!context?.enabled()) return
  const affinities = new Set(mappings.get(owner)?.get(sessionId) ?? [])
  if (options.affinityId) affinities.add(options.affinityId)
  for (const affinity of affinities) {
    if (loadPersistedSession(context.cwd, affinity)?.kiroSessionId === sessionId)
      clearPersistedSession(context.cwd, affinity)
  }
  const active = closing.get(owner)?.get(sessionId)
  if (active) {
    if (options.keepTurn === false) notifyRetirement(owner, sessionId, false)
    return active
  }
  const entry = context.registry.get(sessionId), path = context.bridgePath(sessionId)
  const error =
    options.error ??
    (entry?.status.kind === "failed" ? context.registry.error(sessionId) : new KiroModeError("closed-session"))
  const native = entry !== undefined && context.registry.close(sessionId) || options.probe === true
  const hadPrompt = context.hasPrompt(sessionId)
  // Register before callbacks run, so a close made from inside one waits for this close.
  let settle!: (work: Promise<void>) => void
  const work = new Promise<void>(resolve => { settle = resolve })
  const sessions = closing.get(owner) ?? new Map<string, Promise<void>>()
  sessions.set(sessionId, work); closing.set(owner, sessions)
  context.reject(sessionId, error)
  const ipc = context.ipc()
  if (path) ipc?.cancelLane?.(path, entry?.bridgeGeneration)
  ipc?.getLaneRouter().unregister(sessionId)
  if (path) context.removeTools(path)
  notifyRetirement(owner, sessionId, options.keepTurn !== false)
  if (hadPrompt) context.notify("session/cancel", { sessionId })
  context.registry.forget(sessionId)
  const hints = mappings.get(owner)
  if (hints && hints.size > V3_FORGOTTEN_SESSION_LIMIT) {
    for (const id of hints.keys()) {
      if (!context.registry.get(id)) hints.delete(id)
      if (hints.size <= V3_FORGOTTEN_SESSION_LIMIT) break
    }
  }
  context.forget(sessionId)
  settle((async () => { if (native && context.running()) {
      try { await context.request("session/close", { sessionId }) } catch (error) { if (options.probe) throw error }
    } })())
  try { await work } finally {
    if (sessions.get(sessionId) === work) sessions.delete(sessionId)
    if (!sessions.size) closing.delete(owner)
  }
}

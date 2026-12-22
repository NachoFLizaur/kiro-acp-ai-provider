import type { ACPSession, AvailableTool, SessionConfigOption } from "./acp-client"
import { KiroModeError, type V3SessionCause } from "./acp-errors"
import { checkInlineSessionMode, mergeSessionConfig, SESSION_CONFIG_LIMITS, v3Engine } from "./kiro-engine"

export type V3SessionStatus =
  | { kind: "registering" }
  | { kind: "loading" }
  | { kind: "ready" }
  | { kind: "failed"; cause: V3SessionCause }
  | { kind: "closing" }

export type V3SessionEvent = { kind: "mode"; modeId: string } | { kind: "failure"; cause: V3SessionCause }
  | { kind: "tools"; tags: Array<{ tag: string; source?: string }> }
  | { kind: "config"; configOptions: SessionConfigOption[] }

export interface V3SessionEntry {
  readonly sessionId: string
  readonly modeId: string
  readonly serverName?: string
  status: V3SessionStatus
  session?: ACPSession
  tools?: AvailableTool[]
  configOptions?: SessionConfigOption[]
  bridgeGeneration?: string
  configEntries?: number
  configBytes?: number
  configSince?: number
}

export interface V3RegistrationTicket { overflow: boolean }

export const V3_FORGOTTEN_SESSION_LIMIT = 1024
const CONFIG_WINDOW_MS = 60_000
export const V3_NOTIFICATION_LIMITS = Object.freeze({
  entries: 256,
  bytes: 1_048_576,
  perSessionEntries: 32,
  perSessionBytes: 262_144
})

export class V3SessionRegistry {
  private readonly sessions = new Map<string, V3SessionEntry>()
  private readonly forgottenSessionIds = new Set<string>()
  private readonly creations = new Set<V3RegistrationTicket>()
  private readonly buffered = new Map<
    string,
    { events: Array<{ event: V3SessionEvent; bytes: number }>; bytes: number }
  >()
  private bufferEntries = 0
  private bufferBytes = 0
  private readonly listeners = new Map<V3SessionEntry, Set<() => void>>()
  private overflowed = false

  beginCreation(): V3RegistrationTicket {
    const ticket = { overflow: this.overflowed }
    this.creations.add(ticket)
    return ticket
  }

  endCreation(ticket: V3RegistrationTicket): void {
    this.creations.delete(ticket)
    if (!this.creations.size) {
      this.clearBuffer()
      this.overflowed = false
    }
  }

  begin(
    sessionId: string,
    modeId: string,
    serverName?: string,
    loading = false,
    ticket?: V3RegistrationTicket
  ): V3SessionEntry {
    if (ticket && !this.creations.has(ticket)) throw new KiroModeError("registration-conflict")
    const previous = this.sessions.get(sessionId)
    if (previous && (!loading || previous.status.kind !== "ready")) throw new KiroModeError("registration-conflict")
    const entry: V3SessionEntry = {
      sessionId,
      modeId,
      serverName,
      status: { kind: loading ? "loading" : "registering" }
    }
    this.sessions.set(sessionId, entry)
    this.forgottenSessionIds.delete(sessionId)
    if (ticket?.overflow) this.fail(sessionId, "registration-overflow")
    const buffered = this.buffered.get(sessionId)
    this.buffered.delete(sessionId)
    for (const { event, bytes } of buffered?.events ?? []) {
      this.bufferEntries--
      this.bufferBytes -= bytes
      this.apply(entry, event)
    }
    return entry
  }

  complete(entry: V3SessionEntry, session: ACPSession): void {
    if (this.sessions.get(entry.sessionId) !== entry) throw new KiroModeError("registration-conflict")
    if (entry.status.kind === "failed" || entry.status.kind === "closing") throw this.error(entry.sessionId)
    checkInlineSessionMode(session, entry.modeId)
    try { session.configOptions = mergeSessionConfig(session.configOptions ?? [], entry.configOptions ?? []) }
    catch (error) { this.fail(entry.sessionId, "config-overflow"); throw error }
    entry.configOptions = session.configOptions
    v3Engine.config!.updateSession(session)
    entry.session = session
    this.promote(entry)
  }

  observe(sessionId: string, event: V3SessionEvent): V3SessionCause | undefined {
    const entry = this.sessions.get(sessionId)
    if (entry) {
      this.apply(entry, event)
      return entry.status.kind === "failed" ? entry.status.cause : undefined
    }
    if (!this.creations.size || this.forgottenSessionIds.has(sessionId)) return
    if (this.overflowed) return
    const bytes = Buffer.byteLength(JSON.stringify({ sessionId, event }))
    const buffered = this.buffered.get(sessionId) ?? { events: [], bytes: 0 }
    // Check budgets before retention so overflow refuses creation instead of discarding evidence.
    if (
      this.bufferEntries >= V3_NOTIFICATION_LIMITS.entries ||
      this.bufferBytes + bytes > V3_NOTIFICATION_LIMITS.bytes ||
      buffered.events.length >= V3_NOTIFICATION_LIMITS.perSessionEntries ||
      buffered.bytes + bytes > V3_NOTIFICATION_LIMITS.perSessionBytes
    ) {
      this.overflowed = true
      for (const ticket of this.creations) ticket.overflow = true
      this.clearBuffer()
      return
    }
    buffered.events.push({ event, bytes })
    buffered.bytes += bytes
    this.buffered.set(sessionId, buffered)
    this.bufferEntries++
    this.bufferBytes += bytes
  }

  private apply(entry: V3SessionEntry, event: V3SessionEvent): void {
    if (entry.status.kind === "failed" || entry.status.kind === "closing") return
    if (event.kind === "failure") this.fail(entry.sessionId, event.cause)
    else if (event.kind === "mode") {
      if (event.modeId !== entry.modeId) this.fail(entry.sessionId, "foreign-mode")
    } else if (event.kind === "config") {
      const now = Date.now()
      // Kiro resends the whole catalogue on every switch, so the input budget covers a minute, not a lifetime.
      if (entry.configSince === undefined || Math.abs(now - entry.configSince) >= CONFIG_WINDOW_MS) {
        entry.configSince = now
        entry.configEntries = entry.configBytes = 0
      }
      // Count raw updates before projection so discarded fields cannot bypass input budgets.
      const entries = (entry.configEntries ?? 0) + Math.max(1, event.configOptions.length)
      let bytes: number
      try { bytes = (entry.configBytes ?? 0) + Buffer.byteLength(JSON.stringify(event.configOptions)) }
      catch { this.fail(entry.sessionId, "config-overflow"); return }
      if (entries > SESSION_CONFIG_LIMITS.entries || bytes > SESSION_CONFIG_LIMITS.bytes) {
        this.fail(entry.sessionId, "config-overflow"); return
      }
      entry.configEntries = entries
      entry.configBytes = bytes
      const mode = event.configOptions.find(option => option.id === "mode")
      if (mode && mode.currentValue !== entry.modeId) { this.fail(entry.sessionId, "foreign-mode"); return }
      try { entry.configOptions = mergeSessionConfig(entry.configOptions ?? [], event.configOptions) }
      catch { this.fail(entry.sessionId, "config-overflow"); return }
      if (entry.session) {
        entry.session.configOptions = entry.configOptions
        v3Engine.config!.updateSession(entry.session)
      }
      this.changed(entry)
    } else {
      const tools: AvailableTool[] = []
      // Check every scoped tag before replacement so foreign tools cannot admit the session.
      for (const item of event.tags) {
        if (item.tag === "load_resource" || item.tag === "tool_call") {
          if (item.source === "builtin") continue
          this.fail(entry.sessionId, "unknown-tool-source")
          return
        }
        if (item.source !== undefined && item.source !== "mcp" && item.source !== "builtin") {
          this.fail(entry.sessionId, "unknown-tool-source")
          return
        }
        const match = /^@([^/]+)\/(.+)$/.exec(item.tag)
        if (!match || match[1] !== entry.serverName || (item.source !== undefined && item.source !== "mcp")) {
          this.fail(entry.sessionId, "foreign-tool")
          return
        }
        tools.push({ name: match[2]!, source: `mcp:${entry.serverName}` })
      }
      if (entry.status.kind === "ready" && entry.serverName && !tools.length) {
        this.fail(entry.sessionId, "own-tools-missing")
        return
      }
      entry.tools = tools
      this.promote(entry)
    }
  }

  // Check reply and owned tags before promotion so incomplete evidence never admits a session.
  private promote(entry: V3SessionEntry): void {
    if (entry.status.kind !== "registering" && entry.status.kind !== "loading" && entry.status.kind !== "ready") return
    if (entry.session && entry.tools !== undefined && (!entry.serverName || entry.tools.length > 0))
      entry.status = { kind: "ready" }
    this.changed(entry)
  }

  waitForReady(entry: V3SessionEntry, timeoutMs = 5000): Promise<void> {
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>
      const listeners = this.listeners.get(entry) ?? new Set<() => void>()
      this.listeners.set(entry, listeners)
      const finish = (error?: Error) => {
        clearTimeout(timer)
        listeners.delete(check)
        if (!listeners.size) this.listeners.delete(entry)
        if (error) reject(error)
        else resolve()
      }
      const check = () => {
        if (this.sessions.get(entry.sessionId) !== entry) return finish(this.error(entry.sessionId))
        if (entry.status.kind === "failed" || entry.status.kind === "closing")
          return finish(this.error(entry.sessionId))
        if (entry.status.kind === "ready") finish()
      }
      listeners.add(check)
      timer = setTimeout(() => {
        if (this.sessions.get(entry.sessionId) === entry) this.fail(entry.sessionId, "readiness-timeout")
        check()
      }, timeoutMs)
      check()
    })
  }

  private changed(entry: V3SessionEntry): void {
    for (const listener of this.listeners.get(entry) ?? []) listener()
  }

  watch(entry: V3SessionEntry, listener: () => void): () => void {
    const listeners = this.listeners.get(entry) ?? new Set<() => void>()
    this.listeners.set(entry, listeners)
    listeners.add(listener)
    return () => { listeners.delete(listener); if (!listeners.size) this.listeners.delete(entry) }
  }

  fail(sessionId: string, cause: V3SessionCause): void {
    const entry = this.sessions.get(sessionId)
    if (entry && entry.status.kind !== "closing" && entry.status.kind !== "failed") {
      entry.status = { kind: "failed", cause }
      this.changed(entry)
    }
  }

  close(sessionId: string): boolean {
    const entry = this.sessions.get(sessionId)
    if (!entry || entry.status.kind === "closing") return false
    entry.status = { kind: "closing" }
    this.changed(entry)
    return true
  }

  forget(sessionId: string): void {
    const entry = this.sessions.get(sessionId)
    this.sessions.delete(sessionId)
    this.forgottenSessionIds.delete(sessionId)
    this.forgottenSessionIds.add(sessionId)
    if (this.forgottenSessionIds.size > V3_FORGOTTEN_SESSION_LIMIT)
      this.forgottenSessionIds.delete(this.forgottenSessionIds.values().next().value!)
    if (entry) this.changed(entry)
  }

  /** Drop a closed session without forgetting its id, so it can load again. */
  release(entry: V3SessionEntry): void {
    if (this.sessions.get(entry.sessionId) === entry) this.sessions.delete(entry.sessionId)
  }

  get(sessionId: string): V3SessionEntry | undefined { return this.sessions.get(sessionId) }

  isReady(sessionId: string): boolean { return this.sessions.get(sessionId)?.status.kind === "ready" }

  isForgotten(sessionId: string): boolean { return this.forgottenSessionIds.has(sessionId) }

  bufferMeasurements(): { entries: number; bytes: number; sessions: number; creations: number; overflowed: boolean } {
    return {
      entries: this.bufferEntries,
      bytes: this.bufferBytes,
      sessions: this.buffered.size,
      creations: this.creations.size,
      overflowed: this.overflowed
    }
  }

  error(sessionId: string): KiroModeError {
    const entry = this.sessions.get(sessionId)
    if (!entry) return new KiroModeError(this.isForgotten(sessionId) ? "closed-session" : "unknown-session")
    const status = entry.status
    if ((status.kind === "registering" || status.kind === "loading") && entry.session) {
      return new KiroModeError(entry.tools === undefined ? "tools-unobserved" : "own-tools-missing")
    }
    return new KiroModeError(status.kind === "failed" ? status.cause : status.kind === "loading" ? "load-incomplete"
      : status.kind === "closing" ? "closed-session" : "registration-incomplete")
  }

  clear(): void {
    // Healthy sessions stay loadable by the next process; unsafe ones stay refused.
    for (const [sessionId, entry] of this.sessions) {
      if (entry.status.kind === "failed" || entry.status.kind === "closing") { this.forget(sessionId); continue }
      this.sessions.delete(sessionId)
      this.changed(entry)
    }
    this.creations.clear()
    this.clearBuffer()
    this.overflowed = false
  }

  private clearBuffer(): void {
    this.buffered.clear()
    this.bufferEntries = 0
    this.bufferBytes = 0
  }
}

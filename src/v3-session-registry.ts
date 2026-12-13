import type { ACPSession, AvailableTool } from "./acp-client"
import { KiroModeError, type V3SessionCause } from "./acp-errors"
import { checkInlineSessionMode } from "./kiro-engine"

export type V3SessionStatus =
  | { kind: "registering" }
  | { kind: "loading" }
  | { kind: "ready" }
  | { kind: "failed"; cause: V3SessionCause }
  | { kind: "closing" }

export type V3SessionEvent = { kind: "mode"; modeId: string } | { kind: "failure"; cause: V3SessionCause }
  | { kind: "tools"; tags: Array<{ tag: string; source?: string }> }

export interface V3SessionEntry {
  readonly sessionId: string
  readonly modeId: string
  readonly serverName?: string
  status: V3SessionStatus
  session?: ACPSession
  tools?: AvailableTool[]
}

export interface V3RegistrationTicket { overflow: boolean }

export const V3_FORGOTTEN_SESSION_LIMIT = 1024
const BUFFER_ENTRIES = 256
const BUFFER_BYTES = 1_048_576

export class V3SessionRegistry {
  private readonly sessions = new Map<string, V3SessionEntry>()
  private readonly forgottenSessionIds = new Set<string>()
  private readonly creations = new Set<V3RegistrationTicket>()
  private readonly buffered = new Map<string, V3SessionEvent[]>()
  private bufferEntries = 0
  private bufferBytes = 0
  private readonly listeners = new Map<V3SessionEntry, Set<() => void>>()

  beginCreation(): V3RegistrationTicket {
    const ticket = { overflow: false }
    this.creations.add(ticket)
    return ticket
  }

  endCreation(ticket: V3RegistrationTicket): void {
    this.creations.delete(ticket)
    if (!this.creations.size) this.clearBuffer()
  }

  begin(sessionId: string, modeId: string, serverName?: string, loading = false, ticket?: V3RegistrationTicket): V3SessionEntry {
    const previous = this.sessions.get(sessionId)
    if (previous && (!loading || previous.status.kind !== "ready")) throw new KiroModeError("registration-conflict")
    const entry: V3SessionEntry = { sessionId, modeId, serverName, status: { kind: loading ? "loading" : "registering" } }
    this.sessions.set(sessionId, entry)
    this.forgottenSessionIds.delete(sessionId)
    if (ticket?.overflow) this.fail(sessionId, "registration-overflow")
    const events = this.buffered.get(sessionId) ?? []
    this.buffered.delete(sessionId)
    for (const event of events) {
      this.bufferEntries--
      this.bufferBytes -= Buffer.byteLength(JSON.stringify({ sessionId, event }))
      this.apply(entry, event)
    }
    return entry
  }

  complete(entry: V3SessionEntry, session: ACPSession): void {
    if (this.sessions.get(entry.sessionId) !== entry) throw new KiroModeError("registration-conflict")
    if (entry.status.kind === "failed" || entry.status.kind === "closing") throw this.error(entry.sessionId)
    checkInlineSessionMode(session, entry.modeId)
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
    const bytes = Buffer.byteLength(JSON.stringify({ sessionId, event }))
    // Read all buffer budgets before retaining evidence; overflow refuses every outstanding creation, never discarding evidence into success.
    if (this.bufferEntries >= BUFFER_ENTRIES || this.bufferBytes + bytes > BUFFER_BYTES) {
      for (const ticket of this.creations) ticket.overflow = true
      this.clearBuffer()
      return
    }
    if ([...this.creations].every(ticket => ticket.overflow)) return
    const events = this.buffered.get(sessionId) ?? []
    events.push(event)
    this.buffered.set(sessionId, events)
    this.bufferEntries++
    this.bufferBytes += bytes
  }

  private apply(entry: V3SessionEntry, event: V3SessionEvent): void {
    if (entry.status.kind === "failed" || entry.status.kind === "closing") return
    if (event.kind === "failure") this.fail(entry.sessionId, event.cause)
    else if (event.kind === "mode") {
      if (event.modeId !== entry.modeId) this.fail(entry.sessionId, "foreign-mode")
    } else {
      const tools: AvailableTool[] = []
      // Validate every scoped tag before replacing cached evidence; only exact own MCP tags and builtin loaders can admit.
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

  // Promote only from this registration's checked reply and complete owned tag observation; absent evidence never admits.
  private promote(entry: V3SessionEntry): void {
    if (entry.status.kind !== "registering" && entry.status.kind !== "loading" && entry.status.kind !== "ready") return
    if (entry.session && entry.tools !== undefined && (!entry.serverName || entry.tools.length > 0)) entry.status = { kind: "ready" }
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
        if (entry.status.kind === "failed" || entry.status.kind === "closing") return finish(this.error(entry.sessionId))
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
    if (this.forgottenSessionIds.size > V3_FORGOTTEN_SESSION_LIMIT) this.forgottenSessionIds.delete(this.forgottenSessionIds.values().next().value!)
    if (entry) this.changed(entry)
  }

  get(sessionId: string): V3SessionEntry | undefined { return this.sessions.get(sessionId) }

  isReady(sessionId: string): boolean { return this.sessions.get(sessionId)?.status.kind === "ready" }

  isForgotten(sessionId: string): boolean { return this.forgottenSessionIds.has(sessionId) }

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
    for (const sessionId of this.sessions.keys()) this.forget(sessionId)
    this.creations.clear()
    this.clearBuffer()
  }

  private clearBuffer(): void {
    this.buffered.clear()
    this.bufferEntries = 0
    this.bufferBytes = 0
  }
}

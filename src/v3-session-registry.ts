import type { ACPSession } from "./acp-client"
import { KiroModeError, type V3SessionCause } from "./acp-errors"

export type V3SessionStatus =
  | { kind: "registering" }
  | { kind: "loading" }
  | { kind: "ready" }
  | { kind: "failed"; cause: V3SessionCause }
  | { kind: "closing" }

export type V3SessionEvent = { kind: "mode"; modeId: string } | { kind: "failure"; cause: V3SessionCause }

export interface V3SessionEntry {
  readonly sessionId: string
  readonly modeId: string
  readonly serverName?: string
  status: V3SessionStatus
  session?: ACPSession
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
    entry.session = session
    entry.status = { kind: "ready" }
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
    else if (event.modeId !== entry.modeId) this.fail(entry.sessionId, "foreign-mode")
  }

  fail(sessionId: string, cause: V3SessionCause): void {
    const entry = this.sessions.get(sessionId)
    if (entry && entry.status.kind !== "closing" && entry.status.kind !== "failed") entry.status = { kind: "failed", cause }
  }

  close(sessionId: string): boolean {
    const entry = this.sessions.get(sessionId)
    if (!entry || entry.status.kind === "closing") return false
    entry.status = { kind: "closing" }
    return true
  }

  forget(sessionId: string): void {
    this.sessions.delete(sessionId)
    this.forgottenSessionIds.delete(sessionId)
    this.forgottenSessionIds.add(sessionId)
    if (this.forgottenSessionIds.size > V3_FORGOTTEN_SESSION_LIMIT) this.forgottenSessionIds.delete(this.forgottenSessionIds.values().next().value!)
  }

  get(sessionId: string): V3SessionEntry | undefined { return this.sessions.get(sessionId) }

  isReady(sessionId: string): boolean { return this.sessions.get(sessionId)?.status.kind === "ready" }

  isForgotten(sessionId: string): boolean { return this.forgottenSessionIds.has(sessionId) }

  error(sessionId: string): KiroModeError {
    const entry = this.sessions.get(sessionId)
    if (!entry) return new KiroModeError(this.isForgotten(sessionId) ? "closed-session" : "unknown-session")
    const status = entry.status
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

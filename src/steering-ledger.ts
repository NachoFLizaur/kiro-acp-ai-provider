import { appendFileSync } from "node:fs"
import { KiroACPError, type ACPClient } from "./acp-client"
import { normalizeUserText } from "./user-message"

type DeliveryState = "steered" | "injected" | "carried" | "delivered"
type UserMessage = { index: number; text: string; textOnly: boolean }

interface DeliveryEntry {
  index: number
  text: string
  state: DeliveryState
  client: ACPClient
  sessionId: string
}

function sameMessage(entry: DeliveryEntry, message: UserMessage): boolean {
  return entry.index === message.index && normalizeUserText(entry.text) === normalizeUserText(message.text)
}

/** Track mid-run user input across model instances and session replays. */
export class SteeringLedger {
  private conversations = new Map<string, DeliveryEntry[]>()
  private watched = new Map<ACPClient, () => void>()
  private unsupported = new WeakSet<ACPClient>()

  private watch(client: ACPClient): void {
    if (this.watched.has(client)) return
    const unsubscribe = client.onSteeringInjected((sessionId, text) => {
      for (const entries of this.conversations.values()) {
        const entry = entries.find(entry => entry.client === client && entry.sessionId === sessionId
          && entry.state === "steered" && entry.text === text)
        if (entry) { entry.state = "injected"; this.unwatchSettledClients(); return }
      }
    })
    this.watched.set(client, unsubscribe)
  }

  private unwatchSettledClients(): void {
    for (const [client, unsubscribe] of this.watched) {
      if (
        [...this.conversations.values()].some(entries =>
          entries.some(entry => entry.client === client && entry.state === "steered")
        )
      )
        continue
      unsubscribe()
      this.watched.delete(client)
    }
  }

  reset(key: string): void {
    this.conversations.delete(key)
    this.unwatchSettledClients()
  }

  entries(key: string): readonly DeliveryEntry[] {
    return this.touch(key) ?? []
  }

  private touch(key: string): DeliveryEntry[] | undefined {
    const entries = this.conversations.get(key)
    if (entries) {
      this.conversations.delete(key)
      this.conversations.set(key, entries)
    }
    return entries
  }

  matching(key: string, messages: UserMessage[]): readonly DeliveryEntry[] {
    return this.entries(key).filter(entry => messages.some(message => sameMessage(entry, message)))
  }

  record(key: string, message: UserMessage, client: ACPClient, sessionId: string, state: DeliveryState): DeliveryEntry {
    let entries = this.touch(key)
    if (!entries) {
      entries = []
      this.conversations.set(key, entries)
      if (this.conversations.size > 128) {
        this.conversations.delete(this.conversations.keys().next().value!)
        this.unwatchSettledClients()
      }
    }
    const existing = entries.find(entry => sameMessage(entry, message))
    if (existing) return existing
    const entry = { index: message.index, text: message.text, state, client, sessionId }
    entries.push(entry)
    if (state === "steered") this.watch(client)
    if (entries.length > 256) {
      entries.shift()
      this.unwatchSettledClients()
    }
    return entry
  }

  async steerMessages(
    key: string,
    messages: UserMessage[],
    client: ACPClient,
    sessionId: string,
    isOpen: () => boolean
  ): Promise<void> {
    let carry = this.unsupported.has(client)
    for (const message of messages) {
      const existing = this.matching(key, [message])[0]
      if (existing) { if (existing.state === "carried") carry = true; continue }
      carry ||= !message.textOnly || !isOpen()
      const entry = this.record(key, message, client, sessionId, carry ? "carried" : "steered")
      if (carry) continue
      try {
        carry = !await client.steer(sessionId, message.text)
      } catch (error) {
        if (error instanceof KiroACPError && error.code === -32601) {
          this.unsupported.add(client)
          if (entry.state === "steered") entry.state = "carried"
        }
        this.logFailure("steer", sessionId, error)
        carry = true
        continue
      }
      if (carry && entry.state === "steered") entry.state = "carried"
    }
    this.unwatchSettledClients()
  }

  async reconcile(key: string): Promise<readonly DeliveryEntry[]> {
    const pending = this.entries(key).filter(entry => entry.state === "steered")
    const cleared = new Set<string>()
    for (const entry of pending) {
      if (cleared.has(entry.sessionId)) continue
      cleared.add(entry.sessionId)
      try { await entry.client.clearSteers(entry.sessionId) }
      catch (error) { this.logFailure("clearSteers", entry.sessionId, error) }
    }
    for (const entry of this.entries(key)) {
      if (entry.state === "steered") entry.state = "carried"
    }
    this.unwatchSettledClients()
    return this.entries(key)
  }

  delivered(entries: readonly DeliveryEntry[]): void {
    for (const entry of entries) if (entry.state === "carried") entry.state = "delivered"
  }

  private logFailure(operation: string, sessionId: string, error: unknown): void {
    const file = process.env.KIRO_ACP_DEBUG_FILE
    if (!file) return
    try { appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), operation, sessionId,
      steeringError: error instanceof Error ? error.message : String(error) }) + "\n") } catch {}
  }
}

const clientLedgers = new WeakMap<ACPClient, SteeringLedger>()

/** Share steering state without retaining discarded model instances. */
export function steeringLedgerFor(client: ACPClient): SteeringLedger {
  let ledger = clientLedgers.get(client)
  if (!ledger) {
    ledger = new SteeringLedger()
    clientLedgers.set(client, ledger)
  }
  return ledger
}

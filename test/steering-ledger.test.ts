import { expect, test } from "bun:test"
import { ACPClient } from "../src/acp-client"
import { SteeringLedger } from "../src/steering-ledger"
import { createKiroAcp } from "../src/kiro-acp-provider"

test("bounds the number of conversations and entries retained", () => {
  const ledger = new SteeringLedger()
  const client = new ACPClient({ cwd: "." })
  for (let index = 0; index < 257; index++) {
    ledger.record("first", { index, text: "message", textOnly: true }, client, "session", "delivered")
  }
  expect(ledger.entries("first")).toHaveLength(256)
  expect(ledger.entries("first")[0].index).toBe(1)
  for (let index = 0; index < 128; index++) {
    ledger.record(`conversation-${index}`, { index: 0, text: "message", textOnly: true }, client, "session", "carried")
  }
  expect(ledger.entries("first")).toEqual([])
  expect(ledger.entries("conversation-0")).toHaveLength(1)
})

test("the provider gives every model the same steering ledger", () => {
  const provider = createKiroAcp()
  const first = provider("first") as any
  const second = provider("second") as any
  expect(first.steeringLedger).toBeInstanceOf(SteeringLedger)
  expect(second.steeringLedger).toBe(first.steeringLedger)
})

test("matches wrapped text only at the same index without substring matches", () => {
  const ledger = new SteeringLedger()
  const client = new ACPClient({ cwd: "." })
  const message = { index: 3, text: "keep this request", textOnly: true }
  ledger.record("conversation", message, client, "session", "carried")
  expect(ledger.matching("conversation", [{ ...message, text: "<system-reminder>The user sent the following message:\nkeep this request</system-reminder>" }])).toHaveLength(1)
  for (const other of [{ ...message, index: 4 }, { ...message, text: "keep" }, { ...message, text: "do not keep this request" }]) {
    expect(ledger.matching("conversation", [other])).toEqual([])
  }
})

test("tracks exact injection text even when no prompt callback is installed", () => {
  const client = new ACPClient({ cwd: "." })
  const ledger = new SteeringLedger()
  ledger.watch(client)
  const first = ledger.record("conversation", { index: 1, text: "continue", textOnly: true }, client, "session", "steered")
  const second = ledger.record("conversation", { index: 2, text: "continue", textOnly: true }, client, "session", "steered")
  const notify = (content: string) => (client as any).handleLine(JSON.stringify({ jsonrpc: "2.0",
    method: "session/update", params: { sessionId: "session", update: { sessionUpdate: "session_info_update",
      _meta: { kiro: { kind: "steering_injected", content } } } } }))
  notify(" continue")
  expect(first.state).toBe("steered")
  notify("continue")
  expect(first.state).toBe("injected")
  expect(second.state).toBe("steered")
  notify("continue")
  expect(second.state).toBe("injected")
})

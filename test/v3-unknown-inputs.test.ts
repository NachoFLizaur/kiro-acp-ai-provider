import { expect, test } from "bun:test"
import { ACPClient } from "../src/acp-client"
import { v3Harness } from "./v3-fixtures"

test("non-object JSON is ignored by v3 dispatch", () => {
  const client = new ACPClient({ cwd: process.cwd(), engine: "v3" })
  for (const value of [null, 12, false, "future", []]) {
    expect(() => Reflect.get(client, "handleLine").call(client, JSON.stringify(value))).not.toThrow()
  }
})

test("unknown server requests receive method-not-found without breaking the turn", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const session = await h.client.createSession()
    h.processes[0]!.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 901, method: "_kiro/future_request", params: {} }) + "\n")
    expect(h.processes[0]!.messages.find(m => m.id === 901)).toEqual({ jsonrpc: "2.0", id: 901, error: { code: -32601, message: "Method not found" } })
    await expect(h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })).resolves.toEqual({ stopReason: "end_turn" })
  } finally { await h.dispose() }
})

test("unknown notifications and observer exceptions do not become agent-mode facts", async () => {
  const h = v3Harness({ onExtension() { throw new Error("observer failed") } })
  try {
    await h.client.start()
    const session = await h.client.createSession()
    expect(() => h.processes[0]!.notify("_kiro/future", { sessionId: session.sessionId, mode: "vibe" })).not.toThrow()
    expect(() => h.processes[0]!.notify("_kiro/policy/changed", {})).not.toThrow()
    expect(h.client.sessionUsable(session.sessionId, "prompt")).toBe(true)
  } finally { await h.dispose() }
})

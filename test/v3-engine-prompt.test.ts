import { afterEach, expect, mock, spyOn, test } from "bun:test"
import * as childProcess from "node:child_process"
import { KiroACPError } from "../src/acp-client"
import { SteeringLedger } from "../src/steering-ledger"
import { v3Harness } from "./v3-fixtures"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
function harness(options = {}) {
  const h = v3Harness(options)
  cleanups.push(() => h.dispose())
  return h
}

test("v3 rejects a busy session before replacing callbacks or sending another prompt", async () => {
  const h = harness()
  h.handle((m) => m.method === "session/prompt")
  await h.client.start()
  const session = await h.client.createSession()
  const firstUpdates = mock(() => {})
  const otherUpdates = mock(() => {})
  const first = h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate: firstUpdates })
  const error = await h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate: otherUpdates }).catch((error) => error)
  expect(error).toBeInstanceOf(KiroACPError)
  expect(error).toMatchObject({ code: -32603, message: "Prompt already in progress" })
  const proc = h.processes[0]!
  proc.notify("session/update", { sessionId: session.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "first answer" } } })
  expect(firstUpdates).toHaveBeenCalledTimes(1)
  expect(otherUpdates).not.toHaveBeenCalled()
  expect(proc.messages.filter((m) => m.method === "session/prompt")).toHaveLength(1)
  expect(proc.messages.some((m) => m.method === "session/cancel")).toBe(false)
  const request = proc.messages.find((m) => m.method === "session/prompt")
  proc.reply(request.id, { stopReason: "end_turn" })
  expect(await first).toEqual({ stopReason: "end_turn" })
  h.handle(() => false)
  expect(await h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })).toEqual({ stopReason: "end_turn" })
})

test("v3 still permits concurrent prompts on different sessions", async () => {
  const h = harness()
  h.handle((m) => m.method === "session/prompt")
  await h.client.start()
  const a = await h.client.createSession()
  const b = await h.client.createSession()
  const first = h.client.prompt({ sessionId: a.sessionId, prompt: [], onUpdate() {} })
  const second = h.client.prompt({ sessionId: b.sessionId, prompt: [], onUpdate() {} })
  const proc = h.processes[0]!
  const requests = proc.messages.filter((m) => m.method === "session/prompt")
  expect(requests).toHaveLength(2)
  for (const request of requests) proc.reply(request.id, { stopReason: "end_turn" })
  expect(await Promise.all([first, second])).toEqual([{ stopReason: "end_turn" }, { stopReason: "end_turn" }])
})

test("v3 steering notifications update the ledger and cancellation keeps its wire shape", async () => {
  const onUpdate = mock(() => {})
  const h = harness({ onUpdate })
  let promptId = -1
  h.handle((m, p) => {
    if (m.method === "session/prompt") { promptId = m.id; return true }
    if (m.method === "_session/steer") {
      p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: {
        kind: "steering_queued", messageId: "message", content: m.params.message,
      } } } })
      p.reply(m.id, { queued: true, messageId: "message" })
      return true
    }
    if (m.method === "_session/steer/clear") { p.reply(m.id, { cleared: true }); return true }
    if (m.method === "session/cancel") { p.reply(promptId, { stopReason: "cancelled" }); return true }
  })
  await h.client.start()
  const session = await h.client.createSession()
  const ledger = new SteeringLedger()
  ledger.watch(h.client)
  const abort = new AbortController()
  const updates = mock(() => {})
  const pending = h.client.prompt({ sessionId: session.sessionId, prompt: [], signal: abort.signal, onUpdate: updates })
  await ledger.steerMessages("conversation", [{ index: 0, text: "Use the new input", textOnly: true }], h.client, session.sessionId, () => true)
  expect(ledger.entries("conversation")[0]?.state).toBe("steered")
  const proc = h.processes[0]!
  for (const kind of ["steering_injected", "steering_cleared"]) proc.notify("session/update", { sessionId: session.sessionId, update: {
    sessionUpdate: "session_info_update", _meta: { kiro: { kind, messageId: "message", content: "Use the new input" } },
  } })
  expect(ledger.entries("conversation")[0]?.state).toBe("injected")
  expect(updates).toHaveBeenCalledTimes(3)
  expect(onUpdate).toHaveBeenCalledTimes(3)
  await h.client.clearSteers(session.sessionId)
  abort.abort()
  expect(await pending).toEqual({ stopReason: "cancelled" })
  expect(proc.messages.find((m) => m.method === "_session/steer").params).toEqual({ sessionId: session.sessionId, message: "Use the new input" })
  expect(proc.messages.find((m) => m.method === "_session/steer/clear").params).toEqual({ sessionId: session.sessionId })
  expect(proc.messages.find((m) => m.method === "session/cancel")).toEqual({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: session.sessionId } })
  h.handle(() => false)
  await h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })
})

test("v3 startup and prompting do not write timeout settings", async () => {
  const exec = spyOn(childProcess, "execFileSync").mockImplementation(() => { throw new Error("Unexpected command") })
  cleanups.push(() => exec.mockRestore())
  const h = harness({ mcpTimeout: 0.5 })
  await h.client.start()
  const session = await h.client.createSession()
  await h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })
  expect(exec).not.toHaveBeenCalled()
  expect(h.spawn.mock.calls.map((call) => call[1])).toEqual([["acp", "--agent-engine", "v3"]])
  expect(h.processes[0]!.messages.some((m) => JSON.stringify(m).includes('"settings"'))).toBe(false)
  expect(h.client.toolTimeLimits.callMs).toBe(30_000)
})

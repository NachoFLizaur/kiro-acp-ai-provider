import { expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { activeCallFixture, deadline, mcpProcess } from "./v3-call-fixture"

// Shorter than the bridge's 5 s limit for its cancellation request, so that limit cannot pass for a cancellation.
const CANCEL_MS = 4000
// The host is told before the bridge exits, and exiting with an open file watcher can take seconds under Bun.
const EXIT_MS = 20_000

for (const action of ["stdin EOF", "SIGKILL"]) test(`${action} cancels the real bridge's host request and fails its owned session`, async () => {
  const h = await activeCallFixture(), bridge = mcpProcess(h.path)
  const events: string[] = []
  let notified!: () => void
  const notification = new Promise<void>(resolve => { notified = resolve })
  h.provider.onToolCallCancelled(id => { events.push(id); notified() })
  const prompt = h.client.prompt({ sessionId: h.session.sessionId, prompt: [], onUpdate() {} }).catch(error => error)
  let reads = 0
  let read: ReturnType<typeof spyOn> | undefined
  try {
    await bridge.request("initialize").response
    bridge.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo", arguments: {} } })
    await h.waitForCalls()
    const callId = h.calls[0].callId
    read = spyOn(fs, "readFileSync").mockImplementation((() => { reads++; throw new Error("Unexpected filesystem read") }) as any)
    if (action === "stdin EOF") bridge.proc.stdin.end()
    else bridge.proc.kill("SIGKILL")
    await deadline(notification, CANCEL_MS)
    const error = await deadline(prompt, CANCEL_MS)
    read.mockRestore(); read = undefined
    expect(error.modeCause).toBe("bridge-disconnected")
    expect(reads).toBe(0)
    expect(h.server.hasRetiredCall(callId)).toBe(true)
    expect(h.server.getPendingCount()).toBe(0)
    expect(events).toEqual([callId])
    expect(h.client.getResidentSession(h.session.sessionId)).toBeUndefined()
    h.server.resolveToolResult({ callId, result: "LATE_SECRET", isError: true })
    await deadline(bridge.proc.exited, EXIT_MS)
  } finally { read?.mockRestore(); await bridge.dispose(); await h.dispose(); await prompt }
}, 40_000)

test("a marked MCP cancellation retires only its call without failing the session", async () => {
  const h = await activeCallFixture(), bridge = mcpProcess(h.path)
  let notify!: () => void
  const cancelled = new Promise<void>(resolve => { notify = resolve })
  h.provider.onToolCallCancelled(() => notify())
  let settled = false
  const prompt = h.client.prompt({ sessionId: h.session.sessionId, prompt: [], onUpdate() {} }).then(value => { settled = true; return value }, error => { settled = true; return error })
  try {
    await bridge.request("initialize").response
    bridge.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo", arguments: {} } })
    await h.waitForCalls()
    bridge.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } })
    await deadline(cancelled)
    await bridge.request("ping").response
    expect(settled).toBe(false)
    expect(h.server.hasRetiredCall(h.calls[0].callId)).toBe(true)
    expect(h.client.sessionUsable(h.session.sessionId, "prompt")).toBe(true)
    expect(bridge.messages.some(message => message.id === 2)).toBe(false)
    h.processes[0]!.reply(h.processes[0]!.messages.find(m => m.method === "session/prompt").id, { stopReason: "end_turn" })
    await prompt
  } finally { await bridge.dispose(); await h.dispose(); await prompt.catch(() => {}) }
})

test("an old-generation unmarked disconnect cannot poison a newer bridge turn", async () => {
  const h = await activeCallFixture(), abort = new AbortController()
  let notify!: () => void
  const cancelled = new Promise<void>(resolve => { notify = resolve })
  h.provider.onToolCallCancelled(() => notify())
  const held = h.post("/tool/pending", { callId: "old", toolName: "echo", laneId: h.path, laneGeneration: "turn" }, abort.signal).catch(() => undefined)
  let read: ReturnType<typeof spyOn> | undefined
  try {
    await h.waitForCalls()
    h.write("next"); h.register("next")
    read = spyOn(fs, "readFileSync")
    abort.abort()
    await held
    await deadline(cancelled)
    const calls = read.mock.calls.length
    read.mockRestore(); read = undefined
    expect(calls).toBe(0)
    expect(h.client.getResidentSession(h.session.sessionId)?.sessionId).toBe(h.session.sessionId)
    expect(h.server.hasRetiredCall("old")).toBe(true)
  } finally { read?.mockRestore(); await h.dispose(); await held }
})

for (const serverKind of ["own", "foreign", "same prefix"]) test(`only ${serverKind} bridge status facts are scoped before failure detection`, async () => {
  const h = await activeCallFixture()
  try {
    const own = Reflect.get(h.client, "sessionMcpEntries").get(h.session.sessionId)[0].name
    h.processes[0]!.notify("_kiro/mcp/status", { sessionId: h.session.sessionId, servers: [
      { name: serverKind === "own" ? own : serverKind === "foreign" ? "other" : own + "-evil", status: "failed" },
    ] })
    expect(h.client.sessionUsable(h.session.sessionId, "prompt")).toBe(serverKind !== "own")
    expect(h.processes[0]!.messages.some(m => m.method === "session/close" && m.params.sessionId === h.session.sessionId)).toBe(serverKind === "own")
  } finally { await h.dispose() }
})

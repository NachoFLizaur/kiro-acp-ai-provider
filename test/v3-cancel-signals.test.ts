import { expect, test } from "bun:test"
import { activeCallFixture, deadline } from "./v3-call-fixture"

for (const action of ["abort", "close", "turn cancelled", "failed own call"]) test(`${action} settles pending work, retires once and notifies the optional host hook`, async () => {
  const h = await activeCallFixture(), notifications: string[] = []
  const host = new AbortController(), abort = new AbortController()
  const off = h.provider.onToolCallCancelled(id => { notifications.push(id); host.abort() })
  h.provider.onToolCallCancelled(() => { throw new Error("observer failure") })
  const prompt = h.client.prompt({ sessionId: h.session.sessionId, prompt: [], signal: abort.signal, onUpdate() {} }).catch(error => error)
  const held = h.post("/tool/pending", { callId: "pending", toolName: "echo", args: {}, laneId: h.path, laneGeneration: "turn" })
  try {
    await h.waitForCalls()
    if (action === "abort") abort.abort()
    if (action === "close") await h.client.closeSession(h.session.sessionId)
    if (action === "turn cancelled") h.processes[0]!.reply(h.processes[0]!.messages.find(m => m.method === "session/prompt").id, { stopReason: "cancelled" })
    if (action === "failed own call") {
      const own = Reflect.get(h.client, "sessionMcpEntries").get(h.session.sessionId)[0].name
      h.server.getLaneRouter().correlate(h.session.sessionId, "kiro-call", "echo", {}, own)
      h.processes[0]!.notify("session/update", { sessionId: h.session.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "kiro-call", status: "failed", _meta: { kiro: {} } } })
    }
    expect(await (await deadline(held)).json()).toEqual({ status: "error", code: "TOOL_CANCELLED", error: "Tool execution was cancelled" })
    expect(h.server.hasRetiredCall("pending")).toBe(true)
    expect(host.signal.aborted).toBe(true)
    expect(notifications).toEqual(["pending"])
    h.server.resolveToolResult({ callId: "pending", result: "LATE_SECRET" })
    expect((await h.post("/tool/result", { callId: "pending", result: "LATE_SECRET", isError: true })).status).toBe(404)
    expect(h.server.cancelToolCall("pending")).toBe(false)
    expect(notifications).toEqual(["pending"])
    off()
  } finally { await h.dispose(); await prompt; await held.catch(() => {}) }
})

test("an authenticated pre-admission marker signals before host execution and suppresses a late request", async () => {
  const h = await activeCallFixture(), notifications: string[] = []
  const off = h.provider.onToolCallCancelled(id => notifications.push(id))
  try {
    expect((await h.post("/tool/cancel", { callId: "early", reason: "mcp-cancelled" })).status).toBe(200)
    expect(notifications).toEqual(["early"])
    expect(h.calls).toEqual([])
    expect(await (await h.post("/tool/pending", { callId: "early", toolName: "echo", laneId: h.path, laneGeneration: "turn" })).json())
      .toEqual({ status: "error", code: "TOOL_CANCELLED", error: "Tool execution was cancelled" })
    expect(h.calls).toEqual([])
    expect(h.client.sessionUsable(h.session.sessionId, "prompt")).toBe(true)
    off()
  } finally { await h.dispose() }
})

test("a settled cancellation permits a fresh generation on the same bridge", async () => {
  const h = await activeCallFixture()
  const first = h.post("/tool/pending", { callId: "old", toolName: "echo", laneId: h.path, laneGeneration: "turn" })
  try {
    await h.waitForCalls()
    Reflect.get(h.client, "sendNotification").call(h.client, "session/cancel", { sessionId: h.session.sessionId })
    expect((await (await deadline(first)).json() as any).code).toBe("TOOL_CANCELLED")
    h.write("next"); h.register("next")
    const second = h.post("/tool/pending", { callId: "new", toolName: "echo", laneId: h.path, laneGeneration: "next" })
    await h.waitForCalls(2)
    h.server.resolveToolResult({ callId: "new", result: "done" })
    expect(await (await deadline(second)).json()).toEqual({ status: "success", result: "done" })
  } finally { await h.dispose(); await first.catch(() => {}) }
})

test("a foreign failed-call correlation cannot cancel the owned bridge", async () => {
  const h = await activeCallFixture(), notifications: string[] = []
  h.provider.onToolCallCancelled(id => notifications.push(id))
  const held = h.post("/tool/pending", { callId: "owned", toolName: "echo", laneId: h.path, laneGeneration: "turn" })
  try {
    await h.waitForCalls()
    h.server.getLaneRouter().correlate(h.session.sessionId, "foreign", "echo", {}, "other-server")
    h.processes[0]!.notify("session/update", { sessionId: h.session.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "foreign", status: "failed" } })
    expect(h.server.hasPendingCall("owned")).toBe(true)
    expect(notifications).toEqual([])
    h.server.resolveToolResult({ callId: "owned", result: "done" })
    expect(await (await deadline(held)).json()).toEqual({ status: "success", result: "done" })
  } finally { await h.dispose(); await held.catch(() => {}) }
})

test("the provider hook follows cloned clients and can be unsubscribed", async () => {
  const h = await activeCallFixture(), clone = h.client.clone(), notifications: string[] = []
  const off = h.provider.onToolCallCancelled(id => notifications.push(id))
  try {
    await clone.start()
    const path = clone.createSessionToolsFilePath("clone")
    const session = await clone.createSessionWithToolsPath(path), server = clone.getIPCServer()!
    clone.bindBridgeGeneration(session.sessionId, "clone-turn")
    let admitted!: () => void
    const admission = new Promise<void>(resolve => { admitted = resolve })
    server.getLaneRouter().register(session.sessionId, () => admitted(), path, "clone-turn")
    const held = fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, { method: "POST", headers: { authorization: `Bearer ${server.getSecret()}` },
      body: JSON.stringify({ callId: "clone-call", toolName: "echo", laneId: path, laneGeneration: "clone-turn" }),
    })
    await deadline(admission)
    server.cancelToolCall("clone-call")
    expect((await (await deadline(held)).json() as any).code).toBe("TOOL_CANCELLED")
    expect(notifications).toEqual(["clone-call"])
    off()
    h.server.retireCall("unobserved")
    expect(notifications).toEqual(["clone-call"])
  } finally { await clone.stop(); await h.dispose() }
})

test("the one bounded retirement cache survives stopping and restarting IPC", async () => {
  const h = await activeCallFixture(), notifications: string[] = []
  h.provider.onToolCallCancelled(id => notifications.push(id))
  const held = h.post("/tool/pending", { callId: "old-runtime", toolName: "echo", laneId: h.path, laneGeneration: "turn" })
  try {
    await h.waitForCalls()
    await h.client.stop()
    expect((await (await deadline(held)).json() as any).code).toBe("TOOL_CANCELLED")
    expect(h.client.hasRetiredToolCall("old-runtime")).toBe(true)
    await h.client.start()
    expect(h.client.getIPCServer()!.hasRetiredCall("old-runtime")).toBe(true)
    h.client.getIPCServer()!.retireCall("old-runtime")
    expect(notifications).toEqual(["old-runtime"])
  } finally { await h.dispose(); await held.catch(() => {}) }
})

test("cancelling after settlement but before the held response write still strips host output", async () => {
  const h = await activeCallFixture(), notifications: string[] = []
  h.provider.onToolCallCancelled(id => notifications.push(id))
  const held = h.post("/tool/pending", { callId: "settling", toolName: "echo", laneId: h.path, laneGeneration: "turn" })
  try {
    await h.waitForCalls()
    h.server.resolveToolResult({ callId: "settling", result: "HOST_SECRET", isError: true })
    Reflect.get(h.client, "sendNotification").call(h.client, "session/cancel", { sessionId: h.session.sessionId })
    expect(await (await deadline(held)).json()).toEqual({ status: "error", code: "TOOL_CANCELLED", error: "Tool execution was cancelled" })
    expect(h.server.hasRetiredCall("settling")).toBe(true)
    expect(notifications).toEqual(["settling"])
  } finally { await h.dispose(); await held.catch(() => {}) }
})

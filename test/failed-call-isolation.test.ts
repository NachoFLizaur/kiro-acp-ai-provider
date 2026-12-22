import { expect, spyOn } from "bun:test"
import { activeCallFixture, deadline } from "./v3-call-fixture"
import { isolatedTests } from "./v3-contract-process"

const test = isolatedTests(import.meta.url)
const cases = [
  { label: "absent", reason: undefined, cancelled: false },
  { label: "cancelled", reason: "cancelled", cancelled: true },
  { label: "error", reason: "error", cancelled: false },
  { label: "denied", reason: "denied", cancelled: false },
  { label: "unknown", reason: "future", cancelled: false },
  { label: "null", reason: null, cancelled: false },
  { label: "number", reason: 1, cancelled: false },
  { label: "boolean", reason: true, cancelled: false },
  { label: "object", reason: { reason: "cancelled" }, cancelled: false },
  { label: "array", reason: ["cancelled"], cancelled: false },
  { label: "padded", reason: "cancelled ", cancelled: false },
  { label: "case changed", reason: "CANCELLED", cancelled: false },
  { label: "empty", reason: "", cancelled: false },
  { label: "oversized", reason: "cancelled" + "x".repeat(1024), cancelled: false },
  { label: "UTF-8 oversized", reason: "é".repeat(32), cancelled: false },
]

for (const entry of cases) test(`a failed native call with ${entry.label} reason settles only its call and preserves its sibling and generation`, async () => {
  const h = await activeCallFixture(), cancelled: string[] = []
  h.provider.onToolCallCancelled?.(id => cancelled.push(id))
  const first = h.post("/tool/pending", { callId: "first", toolName: "echo", args: { path: "a" }, laneId: h.path, laneGeneration: "turn" })
  const second = h.post("/tool/pending", { callId: "second", toolName: "echo", args: { path: "b" }, laneId: h.path, laneGeneration: "turn" })
  let later: Promise<Response> | undefined, settle: ReturnType<typeof spyOn> | undefined, cancel: ReturnType<typeof spyOn> | undefined
  try {
    await h.waitForCalls(2)
    const own = Reflect.get(h.client, "sessionMcpEntries").get(h.session.sessionId)[0].name
    const update = (toolCallId: string) => h.processes[0]!.notify("session/update", { sessionId: h.session.sessionId, update: {
        sessionUpdate: "tool_call_update", toolCallId, status: "failed", _meta: { kiro: { serverName: own, ...(entry.reason !== undefined ? { failureReason: entry.reason } : {}) } },
      } })
    h.server.getLaneRouter().correlate(h.session.sessionId, "native-first", "echo", { path: "a" }, own)
    h.server.getLaneRouter().correlate(h.session.sessionId, "native-second", "echo", { path: "b" }, own)
    update("native-first")
    expect(await (await deadline(first)).json()).toEqual(entry.cancelled
      ? { status: "error", code: "TOOL_CANCELLED", error: "Tool execution was cancelled" }
      : { status: "error", error: "Kiro reported tool failure" })
    expect(h.server.hasPendingCall("second")).toBe(true)
    expect(cancelled).toEqual(entry.cancelled ? ["first"] : [])
    expect(h.server.hasRetiredCall("first")).toBe(entry.cancelled)
    h.server.resolveToolResult({ callId: "second", result: "sibling" })
    expect(await (await deadline(second)).json()).toEqual({ status: "success", result: "sibling" })
    later = h.post("/tool/pending", { callId: "later", toolName: "echo", args: {}, laneId: h.path, laneGeneration: "turn" })
    await h.waitForCalls(3)
    h.server.getLaneRouter().correlate(h.session.sessionId, "native-later", "echo", {}, own)
    h.server.resolveToolResult({ callId: "later", result: "later" })
    expect(await (await deadline(later)).json()).toEqual({ status: "success", result: "later" })
    settle = spyOn(h.server, "resolveToolResult")
    cancel = spyOn(h.server, "cancelToolCall")
    update("native-later")
    update("native-first")
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(settle).not.toHaveBeenCalled()
    expect(cancel).not.toHaveBeenCalled()
    expect(h.server.hasRetiredCall("second")).toBe(false)
    expect(h.server.hasRetiredCall("later")).toBe(false)
    expect(cancelled).toEqual(entry.cancelled ? ["first"] : [])
    expect(h.server.getLaneRouter().getLaneGeneration(h.path)).toBe("turn")
    expect(h.server.getLaneRouter().isCancelled({ laneId: h.path, laneGeneration: "turn" })).toBe(false)
    expect(h.client.sessionUsable(h.session.sessionId, "prompt")).toBe(true)
    expect(h.processes.flatMap(process => process.messages).some(message => message.params?.sessionId === h.session.sessionId &&
      (message.method === "session/cancel" || message.method === "session/close"))).toBe(false)
  } finally { settle?.mockRestore(); cancel?.mockRestore(); await h.dispose(); await first.catch(() => {}); await second.catch(() => {}); await later?.catch(() => {}) }
})

for (const status of ["failed", "completed"] as const)
  for (const identity of ["other-server", null, 7, {}, ["other-server"]])
    test(`an explicit conflicting ${typeof identity === "object" ? JSON.stringify(identity) : identity} identity cannot borrow an owned ${status} correlation`, async () => {
      const h = await activeCallFixture(), cancelled: string[] = []
      h.provider.onToolCallCancelled?.(id => cancelled.push(id))
      const a = h.post("/tool/pending", { callId: "a", toolName: "echo", args: { key: "a" }, laneId: h.path, laneGeneration: "turn" })
      const b = h.post("/tool/pending", { callId: "b", toolName: "echo", args: { key: "b" }, laneId: h.path, laneGeneration: "turn" })
      try {
        await h.waitForCalls(2)
        const own = Reflect.get(h.client, "sessionMcpEntries").get(h.session.sessionId)[0].name, router = h.server.getLaneRouter()
        router.correlate(h.session.sessionId, "native-a", "echo", { key: "a" }, own)
        const update = (serverName: unknown) =>
          h.processes[0]!.notify("session/update", {
            sessionId: h.session.sessionId,
            update: { sessionUpdate: "tool_call_update", toolCallId: "native-a", status, _meta: { kiro: { serverName, failureReason: "cancelled" } } }
          })
        update(identity)
        await new Promise<void>(resolve => setImmediate(resolve))
        expect(h.server.hasPendingCall("a")).toBe(true)
        expect(h.server.hasPendingCall("b")).toBe(true)
        expect(cancelled).toEqual([])
        expect(router.hasToolCall(h.session.sessionId, "native-a", own)).toBe(true)
        h.processes[0]!.notify("session/update", {
          sessionId: h.session.sessionId,
          update: { sessionUpdate: "tool_call_update", toolCallId: "native-a", status: "failed", _meta: { kiro: { serverName: own, failureReason: "cancelled" } } }
        })
        expect(await (await deadline(a)).json()).toMatchObject({ code: "TOOL_CANCELLED" })
        h.server.resolveToolResult({ callId: "b", result: "sibling" })
        expect(await (await deadline(b)).json()).toEqual({ status: "success", result: "sibling" })
        expect(cancelled).toEqual(["a"])
        expect(router.getLaneGeneration(h.path)).toBe("turn")
      } finally { await h.dispose(); await Promise.allSettled([a, b]) }
    })

for (const order of ["before", "after"] as const) test(`a foreign announcement ${order} IPC arrival cannot bind an owned host call or authorize an own-looking failure`, async () => {
  const h = await activeCallFixture(), cancelled: string[] = []
  h.provider.onToolCallCancelled?.(id => cancelled.push(id))
  if (order === "before") h.server.getLaneRouter().correlate(h.session.sessionId, "native-a", "echo", { key: "a" }, "other-server")
  const a = h.post("/tool/pending", { callId: "a", toolName: "echo", args: { key: "a" }, laneId: h.path, laneGeneration: "turn" })
  const b = h.post("/tool/pending", { callId: "b", toolName: "echo", args: { key: "b" }, laneId: h.path, laneGeneration: "turn" })
  try {
    await h.waitForCalls(2)
    const own = Reflect.get(h.client, "sessionMcpEntries").get(h.session.sessionId)[0].name, router = h.server.getLaneRouter()
    if (order === "after") router.correlate(h.session.sessionId, "native-a", "echo", { key: "a" }, "other-server")
    expect(router.getHostCallId(h.session.sessionId, "native-a")).toBeUndefined()
    h.processes[0]!.notify("session/update", {
      sessionId: h.session.sessionId,
      update: { sessionUpdate: "tool_call_update", toolCallId: "native-a", status: "failed", _meta: { kiro: { serverName: own, failureReason: "cancelled" } } }
    })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(h.server.hasPendingCall("a")).toBe(true)
    expect(h.server.hasPendingCall("b")).toBe(true)
    expect(cancelled).toEqual([])
    router.correlate(h.session.sessionId, "native-a", "echo", { key: "a" }, own)
    h.processes[0]!.notify("session/update", {
      sessionId: h.session.sessionId,
      update: { sessionUpdate: "tool_call_update", toolCallId: "native-a", status: "failed", _meta: { kiro: { failureReason: "cancelled" } } }
    })
    expect(await (await deadline(a)).json()).toMatchObject({ code: "TOOL_CANCELLED" })
    h.server.resolveToolResult({ callId: "b", result: "sibling" })
    expect(await (await deadline(b)).json()).toEqual({ status: "success", result: "sibling" })
    expect(cancelled).toEqual(["a"])
  } finally { await h.dispose(); await Promise.allSettled([a, b]) }
})

test("a failed update cannot use correlation from a superseded lane generation", async () => {
  const h = await activeCallFixture(), cancelled: string[] = []
  h.provider.onToolCallCancelled?.(id => cancelled.push(id))
  const held = h.post("/tool/pending", { callId: "held", toolName: "echo", args: {}, laneId: h.path, laneGeneration: "turn" })
  try {
    await h.waitForCalls()
    const own = Reflect.get(h.client, "sessionMcpEntries").get(h.session.sessionId)[0].name
    h.server.getLaneRouter().correlate(h.session.sessionId, "native", "echo", {}, own)
    h.write("next")
    h.client.bindBridgeGeneration(h.session.sessionId, "next")
    h.processes[0]!.notify("session/update", {
      sessionId: h.session.sessionId,
      update: { sessionUpdate: "tool_call_update", toolCallId: "native", status: "failed", _meta: { kiro: { serverName: own, failureReason: "cancelled" } } }
    })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(h.server.hasPendingCall("held")).toBe(true)
    expect(cancelled).toEqual([])
  } finally { await h.dispose(); await held.catch(() => {}) }
})

for (const identity of ["own", "absent", "foreign"]) test(`an announcement that failed before any host call, with ${identity} identity`, async () => {
  const h = await activeCallFixture(), router = h.server.getLaneRouter(), sessionId = h.session.sessionId
  const own = Reflect.get(h.client, "sessionMcpEntries").get(sessionId)[0].name
  const end = (toolCallId: string, ended: string) => h.processes[0]!.notify("session/update", { sessionId, update: {
      sessionUpdate: "tool_call_update", toolCallId, status: ended, ...(identity === "absent" ? {} : { _meta: { kiro: { serverName: identity === "own" ? own : "other" } } })
    } })
  let retry: Promise<Response> | undefined
  try {
    router.correlate(sessionId, "denied", "echo", { path: "a" }, own)
    end("denied", "failed")
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(router.hasToolCall(sessionId, "denied", own)).toBe(identity === "foreign")
    if (identity === "foreign") return
    router.correlate(sessionId, "retry", "echo", { path: "a" }, own)
    retry = h.post("/tool/pending", { callId: "host", toolName: "echo", args: { path: "a" }, laneId: h.path, laneGeneration: "turn" })
    await h.waitForCalls()
    expect(router.getHostCallId(sessionId, "retry")).toBe("host")
    end("retry", "failed")
    expect(await (await deadline(retry)).json()).toEqual({ status: "error", error: "Kiro reported tool failure" })
  } finally { await h.dispose(); await retry?.catch(() => {}) }
})

test("the late host call of a completed announcement does not take a later identical one", async () => {
  const h = await activeCallFixture(), router = h.server.getLaneRouter(), sessionId = h.session.sessionId
  const own = Reflect.get(h.client, "sessionMcpEntries").get(sessionId)[0].name, held: Promise<Response>[] = []
  const update = (toolCallId: string, status: string) => h.processes[0]!.notify("session/update", { sessionId, update: {
    sessionUpdate: "tool_call_update", toolCallId, status, _meta: { kiro: { serverName: own } } } })
  const call = async (callId: string) => {
    held.push(h.post("/tool/pending", { callId, toolName: "echo", args: { path: "a" }, laneId: h.path, laneGeneration: "turn" }))
    await h.waitForCalls(held.length)
  }
  try {
    router.correlate(sessionId, "first", "echo", { path: "a" }, own)
    update("first", "completed")
    await new Promise<void>(resolve => setImmediate(resolve))
    router.correlate(sessionId, "second", "echo", { path: "a" }, own)
    await call("host-first")
    expect(router.getHostCallId(sessionId, "first")).toBe("host-first")
    expect(router.getHostCallId(sessionId, "second")).toBeUndefined()
    await call("host-second")
    expect(router.getHostCallId(sessionId, "second")).toBe("host-second")
    update("second", "failed")
    expect(await (await deadline(held[1]!)).json()).toEqual({ status: "error", error: "Kiro reported tool failure" })
    expect(h.server.hasPendingCall("host-first")).toBe(true)
  } finally { await h.dispose(); await Promise.allSettled(held) }
})

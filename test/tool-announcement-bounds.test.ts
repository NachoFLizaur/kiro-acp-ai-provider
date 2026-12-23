import { expect, spyOn, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { LaneRouter } from "../src/lane-router"
import { v3Harness } from "./v3-fixtures"
import { isolatedTests } from "./v3-contract-process"

const isolated = isolatedTests(import.meta.url)

test("a lane refuses excessive announcements before retaining another correlation", () => {
  const router = new LaneRouter()
  router.register("session", () => {})
  for (let i = 0; i < 4096; i++) router.correlate("session", `call-${i}`, "echo", {})
  expect(() => router.correlate("session", "overflow", "echo", {})).toThrow("announcement budget")
  expect(Reflect.get(router, "lanes").get("session").pendingCorrelations.size).toBe(4096)
})

test("a lane bounds aggregate argument bytes while allowing several bridge-sized calls", () => {
  const router = new LaneRouter(), args = { text: "x".repeat(5 * 1024 * 1024) }
  router.register("session", () => {})
  for (let i = 0; i < 12; i++) router.correlate("session", `call-${i}`, "echo", args)
  expect(() => router.correlate("session", "overflow", "echo", args)).toThrow("announcement budget")
  expect(Reflect.get(router, "lanes").get("session").pendingCorrelations.size).toBe(12)
})

test.each([{}, 42, "", "x".repeat(1025)])("a lane refuses an invalid announcement id: %j", id => {
  const router = new LaneRouter()
  router.register("session", () => {})
  expect(() => router.correlate("session", id as string, "echo", {})).toThrow("announcement")
  expect(Reflect.get(router, "lanes").get("session").pendingCorrelations.size).toBe(0)
})

test("a lane rejects a single argument record above the bridge call allowance", () => {
  const router = new LaneRouter()
  router.register("session", () => {})
  expect(() => router.correlate("session", "call", "echo", { text: "x".repeat(11 * 1024 * 1024) })).toThrow("announcement")
})

test("replacing one correlation cannot reset the per-turn announcement budget", () => {
  const router = new LaneRouter()
  router.register("session", () => {})
  for (let i = 0; i < 4096; i++) router.correlate("session", "same", "echo", { i })
  expect(() => router.correlate("session", "same", "echo", {})).toThrow("announcement budget")
  expect(Reflect.get(router, "lanes").get("session").pendingCorrelations.size).toBe(1)
})

test("six near-maximum bridge argument records fit the aggregate allowance", () => {
  const router = new LaneRouter(), args = { text: "x".repeat(10 * 1024 * 1024 - 1024) }
  router.register("session", () => {})
  for (let i = 0; i < 6; i++) router.correlate("session", `call-${i}`, "echo", args)
  expect(Reflect.get(router, "lanes").get("session").pendingCorrelations.size).toBe(6)
})

isolated("model announcements after stream closure are matched only while the native tool turn is held", async () => {
  const h = v3Harness(), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  let sid = ""
  let late: (update: any) => void = () => {}
  let pending: ReturnType<typeof spyOn> | undefined
  const original = h.client.prompt.bind(h.client)
  const observe = spyOn(h.client, "prompt").mockImplementation(options => { late = options.onUpdate; return original(options) })
  h.handle((message, process) => {
    if (message.method !== "session/prompt") return
    sid = message.params.sessionId
    const lane = Reflect.get(model, "sessionToolsFiles").get(sid)
    h.client.getLaneRouter()!.route({ callId: "active", toolName: "echo", args: {}, laneId: lane.filePath, laneGeneration: lane.generation })
    process.notify("session/update", { sessionId: sid, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage" } } } })
    return true
  })
  try {
    await h.client.start()
    pending = spyOn(h.client.getIPCServer()!, "hasPendingCall").mockReturnValue(true)
    const result = await model.doStream({ tools: [{ type: "function", name: "echo", inputSchema: { type: "object" } }], prompt: [{ role: "user", content: [{ type: "text", text: "query" }] }] })
    for await (const _ of result.stream) {}
    const correlate = spyOn(h.client.getLaneRouter()!, "correlate")
    try {
      late({ sessionUpdate: "tool_call", toolCallId: "late", toolName: "echo", rawInput: {} })
      expect(correlate).toHaveBeenCalledTimes(1)
      Reflect.get(model, "pendingTurns").clear()
      late({ sessionUpdate: "tool_call", toolCallId: "later", toolName: "echo", rawInput: {} })
      expect(correlate).toHaveBeenCalledTimes(1)
    } finally { correlate.mockRestore() }
  } finally { pending?.mockRestore(); observe.mockRestore(); await h.dispose() }
})

isolated("model announcement budgets survive response boundaries and cancel before unbounded retention", async () => {
  const h = v3Harness(), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  let sid = "", id = 0, cancelled = false
  h.handle((message, process) => {
    if (message.method === "session/prompt") { sid = message.params.sessionId; id = message.id; return true }
    if (message.method === "session/cancel") { cancelled = true; process.reply(id, { stopReason: "cancelled" }); return true }
  })
  let correlate: ReturnType<typeof spyOn> | undefined
  try {
    const result = await model.doStream({ tools: [{ type: "function", name: "echo", inputSchema: { type: "object" } }], prompt: [{ role: "user", content: [{ type: "text", text: "query" }] }] })
    correlate = spyOn(h.client.getLaneRouter()!, "correlate").mockImplementation(() => {})
    const process = h.processes[0]!
    for (let i = 0; i < 4097; i++) {
      process.notify("session/update", { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: `call-${i}`, toolName: "echo", rawInput: {} } })
      if (i % 64 === 0) process.notify("session/update", { sessionId: sid, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage" } } } })
    }
    for (let i = 0; i < 200 && !cancelled; i++) await new Promise<void>(resolve => setImmediate(resolve))
    expect(cancelled).toBe(true)
    await expect(result.stream.getReader().read()).rejects.toThrow("announcement budget")
    expect(correlate.mock.calls.length).toBe(4096)
  } finally { correlate?.mockRestore(); await h.dispose() }
})

isolated("a resumed tool segment shares its native turn's announcement budget", async () => {
  const h = v3Harness(), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  const tools = [{ type: "function" as const, name: "echo", inputSchema: {} }], headers = { "x-opencode-session-id": "owner" }
  let sid = "", id = 0, correlate: ReturnType<typeof spyOn> | undefined, pending: ReturnType<typeof spyOn> | undefined, delivery: ReturnType<typeof spyOn> | undefined
  h.handle((message, process) => {
    if (message.method === "session/prompt") { sid = message.params.sessionId; id = message.id; return true }
    if (message.method === "session/cancel") { process.reply(id, { stopReason: "cancelled" }); return true }
  })
  try {
    const first = await model.doStream({ tools, headers, prompt: [{ role: "user", content: [{ type: "text", text: "query" }] }] })
    const router = h.client.getLaneRouter()!, server = h.client.getIPCServer()!, process = h.processes[0]!
    correlate = spyOn(router, "correlate").mockImplementation(() => {})
    pending = spyOn(server, "hasPendingCall").mockReturnValue(true)
    delivery = spyOn(server, "resolveToolResult").mockImplementation(() => {})
    const announce = (n: number) => process.notify("session/update", { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: `notice-${n}`, toolName: "native", rawInput: {} } })
    for (let n = 0; n < 4095; n++) announce(n)
    for (let n = 0; correlate.mock.calls.length < 4095 && n < 200; n++) await new Promise<void>(resolve => setImmediate(resolve))
    expect(correlate.mock.calls).toHaveLength(4095)
    const lane = Reflect.get(model, "sessionToolsFiles").get(sid)
    router.route({ callId: "host", toolName: "echo", args: {}, laneId: lane.filePath, laneGeneration: lane.generation })
    for await (const _ of first.stream) {}
    const resumed = await model.doStream({
      tools,
      headers,
      prompt: [{ role: "tool", content: [{ type: "tool-result", toolCallId: "host", toolName: "echo", output: { type: "text", value: "ok" } }] }]
    })
    const reading = (async () => { for await (const _ of resumed.stream) {} })()
    void reading.catch(() => {})
    announce(4095); announce(4096)
    process.reply(id, { stopReason: "end_turn" })
    await expect(reading).rejects.toThrow("announcement budget")
    expect(correlate.mock.calls).toHaveLength(4096)
  } finally { delivery?.mockRestore(); pending?.mockRestore(); correlate?.mockRestore(); await h.dispose() }
})

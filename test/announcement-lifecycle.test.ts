import { expect, spyOn } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { LaneRouter } from "../src/lane-router"
import { ToolAnnouncements } from "../src/tool-announcements"
import { v3Harness } from "./v3-fixtures"
import { isolatedTests } from "./v3-contract-process"

const test = isolatedTests(import.meta.url)
test("forgotten lane correlations release their retained announcement allowance", () => {
  const router = new LaneRouter(), args = { text: "x".repeat(3 * 1024 * 1024) }
  router.register("session", () => {})
  for (let i = 0; i < 20; i++) { router.correlate("session", `call-${i}`, "native", args); router.forgetToolCall("session", `call-${i}`) }
  expect(() => router.correlate("session", "last", "native", { text: "x".repeat(5 * 1024 * 1024) })).not.toThrow()
})

for (const engine of ["v2"] as const) test(`${engine} releases completed native announcements during a long prompt`, async () => {
  const h = v3Harness({ engine, agent: engine === "v2" ? undefined : "code" }), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  let onUpdate: (update: any) => void = () => {}, id = 0
  const prompt = h.client.prompt.bind(h.client), observe = spyOn(h.client, "prompt").mockImplementation(options => { onUpdate = options.onUpdate; return prompt(options) })
  h.handle(message => { if (message.method === "session/prompt") { id = message.id; return true } })
  try {
    const result = await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "query" }] }] })
    const reading = (async () => { for await (const _ of result.stream) {} })()
    void reading.catch(() => {})
    const args = { text: "x".repeat(3 * 1024 * 1024) }
    for (let i = 0; i < 20; i++) {
      onUpdate({ sessionUpdate: "tool_call", toolCallId: `native-${i}`, toolName: "native", rawInput: args })
      onUpdate({ sessionUpdate: "tool_call_update", toolCallId: `native-${i}`, status: "completed" })
    }
    onUpdate({ sessionUpdate: "tool_call", toolCallId: "last", toolName: "native", rawInput: { text: "x".repeat(5 * 1024 * 1024) } })
    h.processes[0]!.reply(id, { stopReason: "end_turn" })
    await reading
  } finally { observe.mockRestore(); await h.dispose() }
})

test("legacy notifications without a tool call id are ignored", async () => {
  const h = v3Harness({ engine: "v2", agent: undefined }), model = new KiroACPLanguageModel("model", { client: h.client })
  h.handle((message, proc) => {
    if (message.method !== "session/prompt") return
    proc.notify("session/update", { sessionId: message.params.sessionId, update: { sessionUpdate: "tool_call", toolName: "native", rawInput: {} } })
    proc.reply(message.id, { stopReason: "end_turn" }); return true
  })
  try { for await (const _ of (await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "query" }] }] })).stream) {} }
  finally { await h.dispose() }
})

test("released duplicate identities restore the complete count allowance", () => {
  const budget = new ToolAnnouncements()
  budget.accept("same", "echo", {}); budget.accept("same", "echo", {}); budget.release("same")
  for (let i = 0; i < 4096; i++) budget.accept(`next-${i}`, "echo", {})
  expect(() => budget.accept("overflow", "echo", {})).toThrow("announcement budget")
})

for (const path of ["expired", "consumed"] as const) test(`${path} legacy correlations release announcement charges`, () => {
  const router = new LaneRouter(), args = { text: "x".repeat(3 * 1024 * 1024) }
  let now = Date.now()
  const clock = spyOn(Date, "now").mockImplementation(() => now)
  router.register("session", call => { const withdraw = Reflect.get(router, "withdraw"); if (withdraw) withdraw.call(router, call.callId) })
  try {
    for (let i = 0; i < 20; i++) {
      router.correlate("session", `native-${i}`, "echo", args)
      if (path === "consumed") router.route({ callId: `host-${i}`, toolName: "echo", args })
      else now += 300001
    }
    expect(() => router.correlate("session", "last", "echo", { text: "x".repeat(5 * 1024 * 1024) })).not.toThrow()
  } finally { clock.mockRestore(); router.clear() }
})

for (const status of ["completed", "failed"] as const) test(`${status} host announcements release their response-boundary identities`, async () => {
  const h = v3Harness(), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  let onUpdate: (update: any) => void = () => {}, id = 0, sid = ""
  const prompt = h.client.prompt.bind(h.client), observe = spyOn(h.client, "prompt").mockImplementation(options => { onUpdate = options.onUpdate; return prompt(options) })
  h.handle(message => { if (message.method === "session/prompt") { id = message.id; sid = message.params.sessionId; return true } })
  try {
    const result = await model.doStream({ tools: [{ type: "function", name: "echo", inputSchema: {} }], prompt: [{ role: "user", content: [{ type: "text", text: "query" }] }] })
    for (let i = 0; i < 4097; i++) { onUpdate({ sessionUpdate: "tool_call", toolCallId: `host-${i}`, toolName: "echo", rawInput: {} }); onUpdate({ sessionUpdate: "tool_call_update", toolCallId: `host-${i}`, status }); h.client.getLaneRouter()!.forgetToolCall(sid, `host-${i}`) }
    expect(h.processes[0]!.messages.some(message => message.method === "session/cancel")).toBe(false)
    h.processes[0]!.reply(id, { stopReason: "end_turn" })
    for await (const _ of result.stream) {}
  } finally { observe.mockRestore(); await h.dispose() }
})

test("host announcements stay bounded when lane forgetting releases only their model charge", async () => {
  const h = v3Harness(), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  let onUpdate: (update: any) => void = () => {}, id = 0, sid = ""
  const prompt = h.client.prompt.bind(h.client), observe = spyOn(h.client, "prompt").mockImplementation(options => { onUpdate = options.onUpdate; return prompt(options) })
  h.handle((message, child) => { if (message.method === "session/prompt") { id = message.id; sid = message.params.sessionId; return true }; if (message.method === "session/cancel") { child.reply(id, { stopReason: "cancelled" }); return true } })
  try {
    const result = await model.doStream({ tools: [{ type: "function", name: "echo", inputSchema: {} }], prompt: [{ role: "user", content: [{ type: "text", text: "query" }] }] })
    for (let i = 0; i <= 4096; i++) { onUpdate({ sessionUpdate: "tool_call", toolCallId: `host-${i}`, toolName: "echo", rawInput: {} }); h.client.getLaneRouter()!.forgetToolCall(sid, `host-${i}`) }
    expect(h.processes[0]!.messages.some(message => message.method === "session/cancel")).toBe(true)
    await expect(result.stream.getReader().read()).rejects.toThrow("announcement budget")
  } finally { observe.mockRestore(); await h.dispose() }
})

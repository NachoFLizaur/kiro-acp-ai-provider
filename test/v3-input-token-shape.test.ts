import { afterEach, expect, spyOn, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { failureFixture } from "./failure-fixtures"
import { failureFixture as v3FailureFixture } from "./v3-failure-fixtures"

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn() })

async function finishUsage(engine: "v2" | "v3", percentage?: number, contextWindow?: number) {
  const h = (engine === "v3" ? v3FailureFixture : failureFixture)({ engine }); cleanup.push(() => h.dispose())
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    if (percentage !== undefined) {
      if (engine === "v3") p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: percentage, breakdown: { tools: { tokens: 6000, percent: 3 } } } } } })
      else p.notify("_kiro.dev/metadata", { sessionId: m.params.sessionId, contextUsagePercentage: percentage })
    }
    p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "abcd" } } })
    p.reply(m.id, { stopReason: "end_turn" }); return true
  })
  const model = new KiroACPLanguageModel("model", { client: h.client, contextWindow, stall: { afterMs: 0 } })
  let usage: any
  for await (const part of (await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })).stream) if (part.type === "finish") usage = part.usage
  return usage
}

for (const [percentage, window, total] of [[12.3456, 100000, 12345], [12.3456, undefined, undefined], [0, 100000, 0], [undefined, 100000, undefined]] as const) test(`v3 exposes noCache for percentage ${String(percentage)} and window ${String(window)}`, async () => {
  const usage = await finishUsage("v3", percentage, window)
  expect(usage.inputTokens).toEqual({ total, noCache: total, cacheRead: undefined, cacheWrite: undefined })
  expect(usage.inputTokens.noCache ?? 0).toBe(total ?? 0)
})

test("v3 and v2 exclude estimated output from the same context total", async () => {
  const v2 = await finishUsage("v2", 1, 100000)
  const v3 = await finishUsage("v3", 1, 100000)
  expect(v2.inputTokens).toEqual({ total: 999, noCache: 999, cacheRead: undefined, cacheWrite: undefined })
  expect(v3.inputTokens).toEqual(v2.inputTokens)
})

test("v3 tool-step finish also reports non-cached input", async () => {
  const h = v3FailureFixture(); cleanup.push(() => h.dispose())
  await h.client.start()
  const pending = spyOn(h.client.getIPCServer()!, "hasPendingCall").mockReturnValue(true)
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  cleanup.push(() => { pending.mockRestore(); ready.mockRestore() })
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    h.client.getLaneRouter()!.route({ callId: "call", toolName: "echo", args: {} })
    p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 1 } } } })
    return true
  })
  const model = new KiroACPLanguageModel("model", { client: h.client, contextWindow: 100000, stall: { afterMs: 0 } })
  let input: any
  for await (const part of (await model.doStream({ tools: [{ type: "function", name: "echo", inputSchema: { type: "object" } }], prompt: [{ role: "user", content: [{ type: "text", text: "echo" }] }] })).stream) if (part.type === "finish") input = part.usage.inputTokens
  expect(input).toEqual({ total: 1000, noCache: 1000, cacheRead: undefined, cacheWrite: undefined })
})

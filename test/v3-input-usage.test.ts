import { afterEach, expect, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { failureFixture } from "./v3-failure-fixtures"
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn() })
for (const contextWindow of [undefined, 100000]) test(`v3 input subtracts estimated output with configured window ${String(contextWindow)}`, async () => {
  const h = failureFixture({ engine: "v3" }); cleanup.push(() => h.dispose())
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 12.3456, breakdown: { tools: { tokens: 6000, percent: 3 } } } } } })
    p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "abcd" } } })
    p.reply(m.id, { stopReason: "end_turn" }); return true
  })
  const model = new KiroACPLanguageModel("model", { client: h.client, contextWindow, stall: { afterMs: 0 } })
  let usage: any
  for await (const part of (await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })).stream) if (part.type === "finish") usage = part.usage
  expect(usage.inputTokens.total).toBe(contextWindow === undefined ? undefined : Math.round(0.123456 * contextWindow) - 1)
  expect(usage.raw.outputEstimated).toBe(true)
})

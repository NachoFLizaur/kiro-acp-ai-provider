import { expect, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Harness } from "./v3-fixtures"

for (const engine of ["v2", "v3"] as const) test(`unread ${engine} text and thought output is bounded and cancels the prompt`, async () => {
  const h = v3Harness({ engine }), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  let promptId = 0, sid = ""
  h.handle((m, p) => {
    if (m.method === "session/prompt") { promptId = m.id; sid = m.params.sessionId; return true }
    if (m.method === "session/cancel") { p.reply(promptId, { stopReason: "cancelled" }); return true }
  })
  try {
    const result = await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "query" }] }] })
    for (let i = 0; i < 2400; i++)
      h.processes[0]!.notify("session/update", { sessionId: sid, update: { sessionUpdate: i % 2 ? "agent_message_chunk" : "agent_thought_chunk", content: { text: "x".repeat(8192) } } })
    for (let i = 0; i < 100 && !h.processes[0]!.messages.some(m => m.method === "session/cancel"); i++) await new Promise<void>(resolve => setImmediate(resolve))
    expect(h.processes[0]!.messages.some(m => m.method === "session/cancel")).toBe(true)
    const budget = Reflect.get(model, "outputBudgets")?.get(result.stream)
    expect(budget).toBeDefined()
    expect(budget.peakBytes).toBeLessThanOrEqual(16 * 1024 * 1024)
    expect(budget.peakParts).toBeGreaterThan(256)
    const reader = result.stream.getReader()
    await expect(reader.read()).rejects.toThrow("output budget")
  } finally { await h.dispose() }
})

test("readable cancellation aborts the native prompt without waiting for more output", async () => {
  const h = v3Harness(), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  let id = 0
  h.handle((m, p) => { if (m.method === "session/prompt") { id = m.id; return true }; if (m.method === "session/cancel") { p.reply(id, { stopReason: "cancelled" }); return true } })
  try {
    const result = await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "query" }] }] })
    await result.stream.cancel("reader left")
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(h.processes[0]!.messages.some(m => m.method === "session/cancel")).toBe(true)
  } finally { await h.dispose() }
})

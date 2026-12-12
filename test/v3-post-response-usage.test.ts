import { expect, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Harness } from "./v3-fixtures"

for (const breakdown of [undefined, { total: { tokens: 10000 }, tools: { tokens: 1000, percent: 0.5 } }]) test(`post-response context does not count output twice: ${!!breakdown}`, async () => {
  const h = v3Harness()
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    const sessionId = m.params.sessionId
    p.notify("session/update", { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x".repeat(400) } } })
    p.notify("session/update", { sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 5, ...(breakdown ? { breakdown } : {}) } } } })
    p.notify("session/update", { sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "turn_completion", promptTurnSummaries: [] } } } })
    p.reply(m.id, { stopReason: "end_turn" })
    return true
  })
  try {
    const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, contextWindow: 200000, stall: { afterMs: 0 } })
    let usage: any
    for await (const part of (await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })).stream) if (part.type === "finish") usage = part.usage
    expect(usage.outputTokens.total).toBe(100)
    expect(usage.inputTokens.total).toBe(9900)
    expect(usage.inputTokens.noCache).toBe(9900)
    expect(usage.inputTokens.total + usage.outputTokens.total).toBe(10000)
  } finally { await h.dispose() }
})

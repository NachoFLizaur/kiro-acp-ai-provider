import { expect, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Engine } from "../src/kiro-engine"
import { v3Harness } from "./v3-fixtures"
import { readFileSync } from "node:fs"

for (const contextWindow of [undefined, 200000]) test(`v3 does not invent a first-turn window: ${contextWindow}`, async () => {
  const h = v3Harness()
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "x".repeat(400) } } })
    p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: {
      kind: "context_usage", usagePercentage: 5, breakdown: { tools: { tokens: 9771, percent: 3.8 }, kiroResponses: { tokens: 1402, percent: 16.5 } },
    } } } })
    p.reply(m.id, { stopReason: "end_turn" }); return true
  })
  try {
    const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, contextWindow, stall: { afterMs: 0 } })
    let usage: any
    for await (const part of (await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })).stream) if (part.type === "finish") usage = part.usage
    expect(usage.inputTokens.total).toBe(contextWindow ? 9900 : undefined)
    expect(usage.outputTokens.total).toBe(100)
    expect(usage.raw.contextWindow).toBe(contextWindow)
    expect(usage.raw.contextWindowEstimated).toBe(false)
  } finally { await h.dispose() }
})

test("a CLI-derived window is marked estimated only when it exists", async () => {
  const h = v3Harness()
  try {
    const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client })
    const usage = Reflect.get(model, "turnUsage").call(model, 4, { contextWindow: 200000 })
    expect(usage.raw.contextWindow).toBe(200000)
    expect(usage.raw.contextWindowEstimated).toBe(true)
  } finally { await h.dispose() }
})

test("a full-capacity breakdown total wins over rounded category shares", () => {
  const mapped = v3Engine.mapNotification!("session/update", { sessionId: "session", update: { sessionUpdate: "session_info_update", _meta: { kiro: {
    kind: "context_usage", usagePercentage: 5, breakdown: { total: { tokens: 200000, percent: 100 }, tools: { tokens: 9771, percent: 3.8 } },
  } } } })
  expect(mapped?.kind === "context" ? mapped.contextWindow : undefined).toBe(200000)
})

test("public context-window guidance stays concise and engine-specific", () => {
  const source = readFileSync(new URL("../src/kiro-acp-provider.ts", import.meta.url), "utf8")
  const property = source.indexOf("  contextWindow?: number")
  const comment = source.slice(source.lastIndexOf("/**", property), property).trim()
  expect(comment.split("\n").length).toBeLessThanOrEqual(3)
  expect(comment).toContain("v3")
  expect(comment).toContain("unknown")
})

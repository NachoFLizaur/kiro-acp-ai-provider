import { expect, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { failureFixture } from "./failure-fixtures"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

const prompt: any = [
  { role: "user", content: [{ type: "text", text: "old" }] },
  { role: "assistant", content: [{ type: "text", text: "x".repeat(6000) }] },
  { role: "user", content: [{ type: "text", text: "next" }] }
]

for (const engine of ["v2", "v3"]) test(`${engine}: a window reported before a model switch is not used, a later one is`, async () => {
  const h: any = engine === "v2" ? failureFixture() : v3Harness()
  const report = (m: any, p: any) => engine === "v2"
    ? p.notify("_kiro.dev/metadata", { sessionId: m.params.sessionId, contextWindow: 300 })
    : p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: {
      kind: "context_usage", usagePercentage: 1, breakdown: { total: { percent: 100, tokens: 300 } } } } } })
  h.handle((m: any, p: any) => {
    if (m.method === "session/prompt") { report(m, p); return }
    if (m.method === "_kiro.dev/commands/execute") {
      report(m, p)
      p.reply(m.id, { success: true, message: "ok" })
      return true
    }
    if (m.method === "session/set_config_option") {
      report(m, p)
      const currentValue = Reflect.get(h.client, "v3Sessions").get(m.params.sessionId).session.modes.currentModeId
      p.reply(m.id, { configOptions: [{ id: "mode", currentValue, options: [] }, ...v3ConfigOptions("other")] })
      return true
    }
  })
  try {
    const model = new KiroACPLanguageModel("other", { client: h.client, stall: { afterMs: 0 } })
    for (let i = 0; i < 2; i++) for await (const _ of (await model.doStream({ prompt })).stream) {}
    const texts = h.processes.flatMap((p: any) => p.messages)
      .filter((m: any) => m.method === "session/prompt").map((m: any) => m.params.prompt[0].text)
    expect(texts).toHaveLength(2)
    expect(texts[0]).not.toContain("truncated.")
    expect(texts[1].length).toBeLessThanOrEqual(1200)
  } finally { await h.dispose() }
})

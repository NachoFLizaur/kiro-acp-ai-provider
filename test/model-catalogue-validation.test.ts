import { expect, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Harness, v3ConfigOptions } from "./v3-fixtures"

for (const engine of ["v2", "v3"] as const) for (const current of ["model", "unlisted"]) test(`${engine} refuses an unlisted model before a setter or prompt, current=${current}`, async () => {
  const h = v3Harness({ engine })
  try {
    await h.client.start()
    h.handle((m, p) => {
      if (m.method !== "session/new") return
      const mode = m.params._meta?.kiro?.modeId ?? h.client.getAgentName()
      p.notify("_kiro/tools/didChange", { sessionId: "catalogue", tags: [] })
      p.reply(m.id, { sessionId: "catalogue", modes: { currentModeId: mode, availableModes: [{ id: mode, name: "Agent" }] },
        models: { currentModelId: current, availableModels: [{ modelId: "model", name: "Model" }] },
        configOptions: [{ id: "mode", currentValue: mode }, ...v3ConfigOptions(current)] })
      return true
    })
    const model = new KiroACPLanguageModel("unlisted", { client: h.client, stall: { afterMs: 0 } })
    await expect(model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "query" }] }] })).rejects.toMatchObject({
      message: 'Unknown model id: "unlisted"',
      data: { reason: "unknown-model" }
    })
    expect(h.processes.flatMap(p => p.messages).some(m => ["session/prompt", "session/set_config_option", "_kiro.dev/commands/execute"].includes(m.method))).toBe(false)
  } finally { await h.dispose() }
})

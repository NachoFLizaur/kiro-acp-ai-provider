import { expect, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

for (const placeholder of [false, true])
  for (const current of ["model", "other"])
    test(`late catalogue is awaited before switching or skipping: placeholder=${placeholder}, current=${current}`, async () => {
      const h = v3Harness()
      let timer: ReturnType<typeof setTimeout> | undefined
      let published = false
      try {
        await h.client.start()
        h.handle((m, p) => {
          if (m.method === "session/new") {
            const mode = m.params._meta.kiro.modeId
            p.notify("_kiro/tools/didChange", { sessionId: "late", tags: [] })
            p.reply(m.id, { sessionId: "late", modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode },
              ...(placeholder ? [{ id: "model", currentValue: "model", options: [{ value: "model" }] }] : []),
              ] })
            timer = setTimeout(() => {
              published = true; p.notify("session/update", { sessionId: "late", update: { sessionUpdate: "config_option_update", configOptions: v3ConfigOptions(current) } })
            }, 10)
            return true
          }
          if (m.method === "session/set_config_option") {
            expect(published).toBe(true)
            p.reply(m.id, { configOptions: v3ConfigOptions(m.params.value) })
            return true
          }
          if (m.method === "session/prompt") expect(published).toBe(true)
        })
        const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
        for await (const part of (await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })).stream) expect(part.type).not.toBe("error")
        expect(h.processes[0]!.messages.filter(m => m.method === "session/set_config_option")).toHaveLength(current === "model" ? 0 : 1)
        expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toHaveLength(1)
      } finally { clearTimeout(timer); await h.dispose() }
    })

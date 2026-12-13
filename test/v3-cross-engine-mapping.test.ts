import { expect, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { persistSession } from "../src/session-storage"
import { v3Harness } from "./v3-fixtures"

test("an incompatible legacy mapping is replaced and replayed without attempting a load", async () => {
  const h = v3Harness({ agent: "code" })
  persistSession(h.cwd, "legacy-session", "conversation", "code")
  h.handle((m, p) => {
    if (m.method !== "session/load") return
    p.reply(m.id, { sessionId: m.params.sessionId, modes: { currentModeId: "legacy-random-agent" },
      configOptions: [{ id: "mode", currentValue: "legacy-random-agent" }],
    })
    return true
  })
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    const result = await model.doStream({ headers: { "x-session-affinity": "conversation" }, prompt: [
      { role: "user", content: [{ type: "text", text: "Remember my first request" }] },
      { role: "assistant", content: [{ type: "text", text: "Remembered" }] },
      { role: "user", content: [{ type: "text", text: "Continue" }] },
    ] })
    for await (const _ of result.stream) {}
    const messages = h.processes[0]!.messages
    expect(messages.filter(m => m.method === "session/load")).toEqual([])
    expect(messages.filter(m => m.method === "session/set_mode")).toEqual([])
    expect(messages.filter(m => m.method === "session/close").some(m => m.params.sessionId === "legacy-session")).toBe(false)
    const prompt = messages.find(m => m.method === "session/prompt")
    expect(prompt.params.sessionId).not.toBe("legacy-session")
    expect(prompt.params.prompt[0].text).toContain("Remember my first request")
    expect(prompt.params.prompt[0].text).toContain("Remembered")
  } finally { await h.dispose() }
})

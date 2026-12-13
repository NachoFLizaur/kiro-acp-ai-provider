import { expect, spyOn, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { persistSession } from "../src/session-storage"
import { inlineAgentId } from "../src/kiro-engine"
import { v3Harness } from "./v3-fixtures"

for (const agent of [undefined, "code"]) for (const load of [false, true]) {
  test(`model uses the inline identity without repairing mode: agent=${agent}, load=${load}`, async () => {
    const h = v3Harness({ agent })
    const readiness = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
    try {
      if (load) persistSession(h.cwd, "saved", "conversation", inlineAgentId(h.client.getOptions()), "v3")
      const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
      const result = await model.doStream({ headers: { "x-session-affinity": "conversation" },
        prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
        ...(agent ? { tools: [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const, properties: {} } }] } : {}),
      })
      const parts = []
      for await (const part of result.stream) parts.push(part)
      expect(parts.filter(part => part.type === "error")).toEqual([])
      const messages = h.processes[0]!.messages
      expect(messages.filter(m => m.method === "session/set_mode")).toEqual([])
      expect(messages.filter(m => m.method === "session/prompt")).toHaveLength(1)
      if (load) expect(messages.filter(m => m.method === "session/load")).toHaveLength(1)
    } finally { readiness.mockRestore(); await h.dispose() }
  })
}

test("a toolless inline identity does not authorize host tools without a configured agent", async () => {
  const h = v3Harness({ agent: undefined })
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client })
    await expect(model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
      tools: [{ type: "function", name: "echo", inputSchema: { type: "object", properties: {} } }],
    })).rejects.toThrow("agent")
    expect(h.spawn).not.toHaveBeenCalled()
  } finally { await h.dispose() }
})

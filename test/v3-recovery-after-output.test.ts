import { expect } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Harness, type FakeACPProcess } from "./v3-fixtures"
import { isolatedTests } from "./v3-contract-process"

const test = isolatedTests(import.meta.url)
const failures: Record<string, (process: FakeACPProcess, sessionId: string) => void> = {
  "mode change": (process, sessionId) =>
    process.notify("session/update", { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } }),
  "foreign tool": (process, sessionId) =>
    process.notify("_kiro/tools/didChange", { sessionId, tags: [{ tag: "@other/echo", source: "mcp" }] }),
}

for (const [failure, fail] of Object.entries(failures))
  for (const kind of ["agent_message_chunk", "agent_thought_chunk"] as const)
    for (const repeat of [false, true]) test(`a ${failure} after a partial ${kind} continues once on a new session (repeated: ${repeat})`, async () => {
      const h = v3Harness(), model = new KiroACPLanguageModel("model", { client: h.client, contextWindow: 10000, stall: { afterMs: 0 } })
      const sent: Array<{ sessionId: string; text: string }> = []
      h.handle((message, process) => {
        if (message.method !== "session/prompt") return
        const { sessionId } = message.params
        sent.push({ sessionId, text: message.params.prompt[0].text })
        const say = (text: string, sessionUpdate = "agent_message_chunk") =>
          process.notify("session/update", { sessionId, update: { sessionUpdate, content: { text } } })
        if (repeat || sent.length === 1) {
          say(`shown-${sent.length}`, kind)
          fail(process, sessionId)
        } else {
          say("continued")
          process.reply(message.id, { stopReason: "end_turn" })
        }
        return true
      })
      try {
        const parts: any[] = []
        for await (const part of (await model.doStream({
          tools: [{ type: "function", name: "echo", inputSchema: { type: "object" } }],
          prompt: [{ role: "user", content: [{ type: "text", text: "question" }] }],
        })).stream) parts.push(part)
        expect(new Set(sent.map(prompt => prompt.sessionId)).size).toBe(2)
        expect(sent).toHaveLength(2)
        const shown = parts.filter(part => part.type.endsWith("-delta")).map(part => part.delta)
        expect(shown).toEqual(repeat ? ["shown-1", "shown-2"] : ["shown-1", "continued"])
        expect(sent[1]!.text.split("shown-1")).toHaveLength(kind === "agent_message_chunk" ? 2 : 1)
        expect(parts.filter(part => part.type === "error")).toHaveLength(repeat ? 1 : 0)
        const frames = h.processes.flatMap(process => process.messages)
        expect(frames.some(frame => frame.method === "session/close" && frame.params.sessionId === sent[0]!.sessionId)).toBe(true)
      } finally { await h.dispose() }
    })

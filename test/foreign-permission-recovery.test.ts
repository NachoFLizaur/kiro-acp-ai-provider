import { expect } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Harness } from "./v3-fixtures"
import { isolatedTests } from "./v3-contract-process"

const test = isolatedTests(import.meta.url)
for (const kind of ["foreign", "builtin"] as const) for (const repeat of [false, true]) test(`${kind} permission retires its ready session with bounded repeated recovery=${repeat}`, async () => {
  const h = v3Harness(), model = new KiroACPLanguageModel("model", { client: h.client, contextWindow: 10000, stall: { afterMs: 0 } })
  const sessions: string[] = []
  h.handle((message, process) => {
    if (message.method !== "session/prompt") return
    const sid = message.params.sessionId
    sessions.push(sid)
    if (repeat || sessions.length === 1) {
      process.notify("session/update", { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { text: "before permission" } } })
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 100 + sessions.length, method: "session/request_permission", params: {
          sessionId: sid, toolCall: { toolCallId: `unsafe-${sessions.length}`, title: kind === "foreign" ? "@other/echo" : "read" },
          options: [{ optionId: "accept", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }],
          _meta: { kiro: kind === "foreign" ? { mcpTool: { identity: { serverName: "other" } } } : { toolId: "fs_read" } },
        } }) + "\n")
    } else process.notify("session/update", { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { text: "recovered" } } })
    process.reply(message.id, { stopReason: "end_turn" })
    return true
  })
  try {
    const parts: any[] = []
    for await (const part of (await model.doStream({ tools: [{ type: "function", name: "echo", inputSchema: { type: "object" } }], prompt: [
        { role: "user", content: [{ type: "text", text: "old question" }] },
        { role: "assistant", content: [{ type: "text", text: "old answer" }] },
        { role: "user", content: [{ type: "text", text: "continue" }] },
      ] })).stream) parts.push(part)
    expect(sessions).toHaveLength(2)
    expect(new Set(sessions).size).toBe(2)
    const frames = h.processes.flatMap(process => process.messages)
    expect(frames.some(frame => frame.method === "session/close" && frame.params.sessionId === sessions[0])).toBe(true)
    expect(frames.filter(frame => frame.method === "session/prompt").at(-1).params.prompt[0].text.length).toBeLessThanOrEqual(40000)
    if (repeat) expect(parts.filter(part => part.type === "error").some(part => /recovery limit/i.test(part.error?.message))).toBe(true)
    else {
      expect(parts.some(part => part.type === "text-delta" && part.delta === "recovered")).toBe(true)
      expect(parts.some(part => part.type === "error")).toBe(false)
    }
  } finally { await h.dispose() }
})

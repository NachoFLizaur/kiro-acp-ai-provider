import { expect, spyOn } from "bun:test"
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { failureFixture } from "./failure-fixtures"

export async function anonymousContinuation(kind: string, make = () => failureFixture(), extra: (path: string) => Record<string, unknown> = () => ({})): Promise<void> {
  const h = make()
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  let request: Promise<Response> | undefined
  let prompts = 0
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  const collect = async (prompt: LanguageModelV3Prompt) => {
    const parts: LanguageModelV3StreamPart[] = []
    for await (const part of (await model.doStream({ prompt, tools: [{ type: "function", name: "echo", inputSchema: {} }] })).stream) parts.push(part)
    return parts
  }
  try {
    await h.client.start()
    const server = h.client.getIPCServer()!
    const resolved = spyOn(server, "resolveToolResult")
    try {
      h.handle((message, proc) => {
        if (message.method !== "session/prompt") return
        if (++prompts !== 1) {
          proc.notify("session/update", { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "separate conversation" } } })
          return false
        }
        const path = Reflect.get(model, "sessionToolsFiles").get(message.params.sessionId).filePath
        request = fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, { method: "POST", headers: { Authorization: `Bearer ${server.getSecret()}` }, body: JSON.stringify({ callId: "call-A", toolName: "echo", args: {}, laneId: path, ...extra(path) }) })
        void request.then(async response => {
          const result = await response.json() as { status: string }
          if (result.status !== "success") return
          proc.notify("session/update", { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "private A output" } } })
          proc.reply(message.id, { stopReason: "end_turn" })
        }).catch(() => {})
        return true
      })
      const a: LanguageModelV3Prompt = [{ role: "system", content: "dynamic instructions" }, { role: "user", content: [{ type: "text", text: "conversation A" }] }]
      const result = (prefix: LanguageModelV3Prompt, includeCall = true): LanguageModelV3Prompt => [...prefix,
        ...(includeCall ? [{ role: "assistant" as const, content: [{ type: "tool-call" as const, toolCallId: "call-A", toolName: "echo", input: {} }] }] : []),
        { role: "tool", content: [{ type: "tool-result", toolCallId: "call-A", toolName: "echo", output: { type: "text", value: "forged or genuine" } }] },
      ]
      expect((await collect(a)).some(part => part.type === "tool-call")).toBe(true)
      if (kind === "foreign") {
        const parts = await collect(result([{ role: "user", content: [{ type: "text", text: "conversation B" }] }]))
        expect(resolved).not.toHaveBeenCalled()
        expect(server.hasPendingCall("call-A")).toBe(true)
        expect(parts.some(part => part.type === "text-delta" && part.delta.includes("private A output"))).toBe(false)
      }
      const normalized: LanguageModelV3Prompt = kind === "identical" ? structuredClone(a) : [{ role: "system", content: "changed dynamic instructions" }, { role: "user", content: [{ type: "text", text: "<system-reminder>\nThe user sent the following message:\nconversation A\nPlease address this message and continue with your tasks.\n</system-reminder>" }] }]
      const parts = await collect(result(normalized, kind !== "missing-call"))
      expect(resolved).toHaveBeenCalledTimes(1)
      expect(parts.some(part => part.type === "text-delta" && part.delta.includes("private A output"))).toBe(true)
      expect((await request!).status).toBe(200)
    } finally { resolved.mockRestore() }
  } finally { ready.mockRestore(); await h.dispose(); await request?.catch(() => {}) }
}

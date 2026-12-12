import { afterEach, expect, spyOn, test } from "bun:test"
import { readFileSync } from "node:fs"
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { ACPClient } from "../src/acp-client"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
async function collect(stream: ReadableStream<LanguageModelV3StreamPart>) {
  const parts: LanguageModelV3StreamPart[] = []
  for await (const part of stream) parts.push(part)
  return parts
}

test("a child tool continuation resumes its open turn despite a shared-affinity reset", async () => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, affinityPrompts: new Map(), stall: { afterMs: 0 } })
  cleanups.push(() => model.shutdownSubClients())
  const ready = spyOn(ACPClient.prototype, "waitForSessionTools").mockResolvedValue(true)
  cleanups.push(() => ready.mockRestore())
  const sessions = new Map<string, any>()
  const calls = new Map<string, any>()
  const hooked = new Set<ACPClient>()
  let serial = 0
  h.handle((m, p) => {
    if (m.method === "session/new") {
      const agent = m.params._meta.kiro.modeId
      const client = agent === h.client.getAgentName() ? h.client : (model as any).subClients.get("shared").client as ACPClient
      const path = m.params.mcpServers[0].args[m.params.mcpServers[0].args.indexOf("--tools") + 1]
      const sessionId = `session-${++serial}`
      sessions.set(sessionId, { client, path, sessionId, proc: p })
      if (!hooked.has(client)) {
        hooked.add(client)
        const pending = spyOn(client.getIPCServer()!, "hasPendingCall").mockReturnValue(true)
        const resolve = spyOn(client.getIPCServer()!, "resolveToolResult").mockImplementation((result) => {
          const entry = calls.get(result.callId)
          entry.proc.notify("session/update", { sessionId: entry.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: result.result } } })
          entry.proc.reply(entry.promptId, { stopReason: "end_turn" })
        })
        cleanups.push(() => { pending.mockRestore(); resolve.mockRestore() })
      }
      p.reply(m.id, { sessionId, modes: { currentModeId: agent }, configOptions: v3ConfigOptions() })
      return true
    }
    if (m.method === "session/prompt") {
      const entry = sessions.get(m.params.sessionId)
      entry.promptId = m.id
      const callId = entry.client === h.client ? "parent-call" : "child-call"
      calls.set(callId, entry)
      entry.client.getLaneRouter().route({ callId, toolName: "echo", args: { text: callId }, laneId: entry.path,
        laneGeneration: JSON.parse(readFileSync(entry.path, "utf8")).laneGeneration })
      return true
    }
  })
  const tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const, properties: { text: { type: "string" } } } }]
  const parent: LanguageModelV3Prompt = [{ role: "user", content: [{ type: "text", text: "Parent task" }] }]
  const child: LanguageModelV3Prompt = [{ role: "user", content: [{ type: "text", text: "Child task" }] }]
  const parentHeaders = { "x-session-affinity": "shared" }
  const childHeaders = { ...parentHeaders, "x-parent-session-id": "parent", "x-session-reset": "true" }
  await collect((await model.doStream({ prompt: parent, tools, headers: parentHeaders })).stream)
  await collect((await model.doStream({ prompt: child, tools, headers: childHeaders })).stream)
  child.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: "child-call", toolName: "echo", input: { text: "child-call" } }] })
  child.push({ role: "tool", content: [{ type: "tool-result", toolCallId: "child-call", toolName: "echo", output: { type: "text", value: "child result" } }] })
  const parts = await collect((await model.doStream({ prompt: child, tools, headers: childHeaders })).stream)
  expect(parts.some((part) => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
  expect(h.processes[1]!.messages.filter((m) => m.method === "session/new")).toHaveLength(1)
  expect(h.processes[1]!.messages.filter((m) => m.method === "session/prompt")).toHaveLength(1)
  expect(h.processes[0]!.messages.filter((m) => m.method === "session/prompt")).toHaveLength(1)
  const entry = calls.get("parent-call")
  entry.proc.reply(entry.promptId, { stopReason: "end_turn" })
})

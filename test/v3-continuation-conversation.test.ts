import { afterEach, expect, spyOn, test } from "bun:test"
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { ACPClient } from "../src/acp-client"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
async function collect(stream: ReadableStream<LanguageModelV3StreamPart>) { const parts: LanguageModelV3StreamPart[] = []; for await (const part of stream) parts.push(part); return parts }
const tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const, properties: {} } }]
function prompt(result = false): LanguageModelV3Prompt {
  return [{ role: "user", content: [{ type: "text", text: "hello" }] }, ...(result ? [
    { role: "assistant" as const, content: [{ type: "tool-call" as const, toolCallId: "call-A", toolName: "echo", input: {} }] },
    { role: "tool" as const, content: [{ type: "tool-result" as const, toolCallId: "call-A", toolName: "echo", output: { type: "text" as const, value: "done" } }] },
  ] : [])]
}

test.each(["affinity", "host", "missing-host"])("a foreign %s cannot resume another conversation's call", async (different) => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  let firstId = -1
  let firstSession = ""
  let count = 0
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    if (++count !== 1) return false
    firstId = m.id; firstSession = m.params.sessionId
    const lane = (model as any).sessionToolsFiles.get(firstSession)
    h.client.getLaneRouter()!.route({ callId: "call-A", toolName: "echo", args: {}, laneId: lane.filePath, laneGeneration: lane.generation })
    return true
  })
  await h.client.start()
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  const pending = spyOn(h.client.getIPCServer()!, "hasPendingCall").mockReturnValue(true)
  const resolve = spyOn(h.client.getIPCServer()!, "resolveToolResult").mockImplementation(() => h.processes[0]!.reply(firstId, { stopReason: "end_turn" }))
  cleanups.push(() => { ready.mockRestore(); pending.mockRestore(); resolve.mockRestore() })
  const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, stall: { afterMs: 0 } })
  const a = { "x-session-affinity": "A", ...(different === "affinity" ? {} : { "x-opencode-session-id": "host-A" }) }
  const b = { "x-session-affinity": different === "affinity" ? "B" : "A", ...(different === "host" ? { "x-opencode-session-id": "host-B" } : {}) }
  await collect((await model.doStream({ prompt: prompt(), tools, headers: a })).stream)
  await collect((await model.doStream({ prompt: prompt(true), tools, headers: b })).stream)
  expect(resolve).not.toHaveBeenCalled()
  expect(model.getSessionId()).toBe(firstSession)
  await collect((await model.doStream({ prompt: prompt(true), tools, headers: a })).stream)
  expect(resolve).toHaveBeenCalledTimes(1)
  expect(count).toBe(2)
})

test("child continuation uses its host identity when affinity names the parent", async () => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, affinityPrompts: new Map(), stall: { afterMs: 0 } })
  cleanups.push(() => model.shutdownSubClients())
  const ready = spyOn(ACPClient.prototype, "waitForSessionTools").mockResolvedValue(true)
  cleanups.push(() => ready.mockRestore())
  let id = -1
  h.handle((m, p) => {
    if (m.method === "session/new") {
      const client = (model as any).subClients.get("child-host").client as ACPClient
      const pending = spyOn(client.getIPCServer()!, "hasPendingCall").mockReturnValue(true)
      const resolve = spyOn(client.getIPCServer()!, "resolveToolResult").mockImplementation(() => p.reply(id, { stopReason: "end_turn" }))
      cleanups.push(() => { pending.mockRestore(); resolve.mockRestore() })
      p.reply(m.id, { sessionId: "child-session", modes: { currentModeId: client.getAgentName() }, configOptions: v3ConfigOptions() })
      return true
    }
    if (m.method === "session/prompt") {
      id = m.id
      const entry = (model as any).subClients.get("child-host")
      const lane = entry.model.sessionToolsFiles.get("child-session")
      entry.client.getLaneRouter().route({ callId: "call-A", toolName: "echo", args: {}, laneId: lane.filePath, laneGeneration: lane.generation })
      return true
    }
  })
  const headers = { "x-session-affinity": "parent", "x-parent-session-id": "parent", "x-opencode-session-id": "child-host", "x-session-reset": "true" }
  await collect((await model.doStream({ prompt: prompt(), tools, headers })).stream)
  const parts = await collect((await model.doStream({ prompt: prompt(true), tools, headers })).stream)
  expect(parts.some((part) => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
  expect(h.processes[0]!.messages.filter((m) => m.method === "session/prompt")).toHaveLength(1)
})

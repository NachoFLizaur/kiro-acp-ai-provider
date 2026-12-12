import { afterEach, expect, spyOn, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
async function collect(stream: ReadableStream<LanguageModelV3StreamPart>) {
  const parts: LanguageModelV3StreamPart[] = []
  for await (const part of stream) parts.push(part)
  return parts
}

test("v3 reuses its registered bridge for two tool turns and rejects a foreign server", async () => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  const timers: Array<ReturnType<typeof setTimeout>> = []
  cleanups.push(() => { for (const timer of timers) clearTimeout(timer) })
  let bridge: any
  let path = ""
  let promptId = -1
  let turn = 0
  const decisions = new Map<number, any>()
  const definitions: any[] = []
  h.handle((m, p) => {
    if (m.method === "session/new") {
      bridge = m.params.mcpServers[0]
      path = bridge.args[bridge.args.indexOf("--tools") + 1]
      p.reply(m.id, { sessionId: "session", modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions() })
      return true
    }
    if (m.method === "session/load") {
      p.reply(m.id, { modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions() })
      return true
    }
    if (m.method === "session/prompt") {
      promptId = m.id
      turn++
      definitions.push(JSON.parse(readFileSync(path, "utf8")))
      timers.push(setTimeout(() => p.reply(m.id, { stopReason: "end_turn" }), 1000))
      p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 100 + turn, method: "session/request_permission", params: {
        sessionId: "session", toolCall: { toolCallId: `call-${turn}`, title: `@${bridge.name}/echo` },
        options: [{ optionId: "accept", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }],
        _meta: { kiro: { mcpTool: { identity: { serverName: bridge.name, toolName: "echo" } } } },
      } }) + "\n")
      return true
    }
    if (m.result?.outcome) {
      decisions.set(m.id, m.result.outcome)
      if (m.id !== 999 && m.result.outcome.optionId === "accept") h.client.getLaneRouter()!.route({
        callId: `call-${turn}`, toolName: "echo", args: { turn }, laneId: path, laneGeneration: definitions.at(-1).laneGeneration,
      })
      else if (m.id !== 999) p.reply(promptId, { stopReason: "end_turn" })
      return true
    }
  })
  await h.client.start()
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  const pending = spyOn(h.client.getIPCServer()!, "hasPendingCall").mockReturnValue(true)
  const resolve = spyOn(h.client.getIPCServer()!, "resolveToolResult").mockImplementation((result) => {
    clearTimeout(timers.at(-1))
    h.processes[0]!.notify("session/update", { sessionId: "session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: result.result } } })
    h.processes[0]!.reply(promptId, { stopReason: "end_turn" })
  })
  cleanups.push(() => { ready.mockRestore(); pending.mockRestore(); resolve.mockRestore() })
  const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, stall: { afterMs: 0 } })
  for (const index of [1, 2]) {
    const prompt: LanguageModelV3Prompt = [{ role: "user", content: [{ type: "text", text: `Echo turn ${index}` }] }]
    const tools = [{ type: "function" as const, name: "echo", description: `turn ${index}`, inputSchema: { type: "object" as const, properties: {} } }]
    const options = { headers: { "x-session-affinity": "two-turns" }, tools }
    const parts = await collect((await model.doStream({ ...options, prompt })).stream)
    expect(parts.some((part) => part.type === "tool-call" && part.toolCallId === `call-${index}`)).toBe(true)
    prompt.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: `call-${index}`, toolName: "echo", input: { turn: index } }] })
    prompt.push({ role: "tool", content: [{ type: "tool-result", toolCallId: `call-${index}`, toolName: "echo", output: { type: "text", value: `answer ${index}` } }] })
    await collect((await model.doStream({ ...options, prompt })).stream)
    expect(decisions.get(100 + index)).toEqual({ outcome: "selected", optionId: "accept" })
  }
  expect(definitions.map((file) => file.tools[0].description)).toEqual(["turn 1", "turn 2"])
  expect((h.client as any).sessionMcpEntries.get("session")[0].name).toBe(bridge.name)
  expect(h.processes[0]!.messages.filter((m) => m.method === "session/load")).toHaveLength(0)
  h.processes[0]!.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 999, method: "session/request_permission", params: {
    sessionId: "session", toolCall: { toolCallId: "foreign" }, options: [{ optionId: "accept", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }],
    _meta: { kiro: { mcpTool: { identity: { serverName: "foreign" } } } },
  } }) + "\n")
  expect(decisions.get(999)).toEqual({ outcome: "selected", optionId: "reject" })
})

test("v3 direct loads refresh the original tools path without replacing its bridge binding", async () => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  h.handle((m, p) => {
    if (m.method !== "session/load") return
    p.reply(m.id, { modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions() })
    return true
  })
  await h.client.start()
  const first = h.client.createSessionToolsFilePath("first")
  const second = h.client.createSessionToolsFilePath("second")
  writeFileSync(first, JSON.stringify({ tools: [{ name: "before" }] }))
  writeFileSync(second, JSON.stringify({ tools: [{ name: "after" }] }))
  const session = await h.client.createSessionWithToolsPath(first)
  await h.client.loadSession(session.sessionId, second)
  const requests = h.processes[0]!.messages
  expect(requests.find((m) => m.method === "session/load").params.mcpServers).toEqual(requests.find((m) => m.method === "session/new").params.mcpServers)
  expect(JSON.parse(readFileSync(first, "utf8")).tools).toEqual([{ name: "after" }])
})

test("v3 cannot replace a busy session's tool definitions through load", async () => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  h.handle((m) => m.method === "session/prompt")
  await h.client.start()
  const first = h.client.createSessionToolsFilePath("first")
  const second = h.client.createSessionToolsFilePath("second")
  writeFileSync(first, JSON.stringify({ tools: [{ name: "before" }] }))
  writeFileSync(second, JSON.stringify({ tools: [{ name: "after" }] }))
  const session = await h.client.createSessionWithToolsPath(first)
  const pending = h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })
  await expect(h.client.loadSession(session.sessionId, second)).rejects.toMatchObject({ code: -32603 })
  expect(JSON.parse(readFileSync(first, "utf8")).tools).toEqual([{ name: "before" }])
  const request = h.processes[0]!.messages.find((m) => m.method === "session/prompt")
  h.processes[0]!.reply(request.id, { stopReason: "end_turn" })
  await pending
})

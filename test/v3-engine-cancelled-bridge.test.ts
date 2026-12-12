import { afterEach, expect, spyOn, test } from "bun:test"
import { readFileSync } from "node:fs"
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { TurnRegistry } from "../src/turn-registry"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
async function collect(stream: ReadableStream<LanguageModelV3StreamPart>) {
  const parts: LanguageModelV3StreamPart[] = []
  for await (const part of stream) parts.push(part)
  return parts
}

test("a settled interrupt permits the next tool turn on the preserved v3 bridge", async () => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  const timers: Array<ReturnType<typeof setTimeout>> = []
  cleanups.push(() => { for (const timer of timers) clearTimeout(timer) })
  let path = ""
  let promptId = -1
  let turn = 0
  const generations: string[] = []
  h.handle((m, p) => {
    if (m.method === "session/new") {
      const entry = m.params.mcpServers[0]
      path = entry.args[entry.args.indexOf("--tools") + 1]
      p.reply(m.id, { sessionId: "session", modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions() })
      return true
    }
    if (m.method === "session/load") { p.reply(m.id, { modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions() }); return true }
    if (m.method === "session/prompt") {
      promptId = m.id
      turn++
      const file = JSON.parse(readFileSync(path, "utf8"))
      generations.push(file.laneGeneration)
      timers.push(setTimeout(() => p.reply(m.id, { stopReason: "end_turn" }), 1000))
      h.client.getLaneRouter()!.route({ callId: `call-${turn}`, toolName: "echo", args: {}, laneId: path, laneGeneration: file.laneGeneration })
      p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 1 } } } })
      return true
    }
    if (m.method === "session/cancel") { clearTimeout(timers.at(-1)); p.reply(promptId, { stopReason: "cancelled" }); return true }
  })
  await h.client.start()
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  const pending = spyOn(h.client.getIPCServer()!, "hasPendingCall").mockReturnValue(true)
  const cancelled: string[] = []
  const cancel = spyOn(h.client.getIPCServer()!, "cancelToolCall").mockImplementation((id) => { cancelled.push(id); return true })
  const resolve = spyOn(h.client.getIPCServer()!, "resolveToolResult").mockImplementation(() => { clearTimeout(timers.at(-1)); h.processes[0]!.reply(promptId, { stopReason: "end_turn" }) })
  cleanups.push(() => { ready.mockRestore(); pending.mockRestore(); cancel.mockRestore(); resolve.mockRestore() })
  const turns = new TurnRegistry()
  const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, turns, stall: { afterMs: 0 } })
  const options = { headers: { "x-session-affinity": "cancelled", "x-opencode-session-id": "host" },
    tools: [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const, properties: {} } }],
  }
  const first: LanguageModelV3Prompt = [{ role: "user", content: [{ type: "text", text: "first" }] }]
  await collect((await model.doStream({ ...options, prompt: first })).stream)
  expect(turns.cancel({ sessionId: "host" })).toBe(true)
  await new Promise<void>((resolve) => setImmediate(resolve))
  const second: LanguageModelV3Prompt = [{ role: "user", content: [{ type: "text", text: "second" }] }]
  const parts = await collect((await model.doStream({ ...options, prompt: second })).stream)
  expect(parts.some((part) => part.type === "tool-call" && part.toolCallId === "call-2")).toBe(true)
  expect(typeof generations[0]).toBe("string")
  expect(generations[1]).not.toBe(generations[0])
  h.client.getLaneRouter()!.route({ callId: "late-old", toolName: "echo", args: {}, laneId: path, laneGeneration: generations[0] })
  expect(cancelled).toContain("late-old")
  second.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: "call-2", toolName: "echo", input: {} }] })
  second.push({ role: "tool", content: [{ type: "tool-result", toolCallId: "call-2", toolName: "echo", output: { type: "text", value: "done" } }] })
  await collect((await model.doStream({ ...options, prompt: second })).stream)
})

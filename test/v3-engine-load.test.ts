import { afterEach, expect, mock, test } from "bun:test"
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { KiroModeError, v2Engine, v3Engine } from "../src/kiro-engine"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
function harness(options = {}) {
  const h = v3Harness(options)
  cleanups.push(() => h.dispose())
  return h
}
async function collect(stream: ReadableStream<LanguageModelV3StreamPart>) {
  const parts: LanguageModelV3StreamPart[] = []
  for await (const part of stream) parts.push(part)
  return parts
}
const history: LanguageModelV3Prompt = [
  { role: "user", content: [{ type: "text", text: "Remember PELICAN-42" }] },
  { role: "assistant", content: [{ type: "text", text: "I will remember it." }] },
  { role: "user", content: [{ type: "text", text: "What did I ask you to remember?" }] },
]

test("v3 load selects the current unique mode and requires an existing record", async () => {
  const h = harness()
  h.handle((m, p) => {
    if (m.method !== "session/load") return
    expect(m.params).toEqual({ sessionId: "saved", cwd: h.cwd, mcpServers: [],
      _meta: { kiro: { modeId: h.client.getAgentName(), requireExisting: true } },
    })
    p.reply(m.id, { modes: { currentModeId: m.params._meta.kiro.modeId, availableModes: [] }, configOptions: v3ConfigOptions() })
    return true
  })
  await h.client.start()
  const loaded = await h.client.loadSession("saved")
  expect(loaded.sessionId).toBe("saved")
  expect(loaded.models.currentModelId).toBe("claude-haiku-5.5")
  expect(loaded.modes.currentModeId).toBe(h.client.getAgentName()!)
})

for (const marked of [true, false]) test(`v3 load replay stays out of active callbacks with replay marker ${marked}`, async () => {
  const onUpdate = mock(() => {})
  const h = harness({ onUpdate })
  const callback = mock(() => {})
  h.client.setPromptCallback("saved", callback)
  h.handle((m, p) => {
    if (m.method !== "session/load") return
    p.notify("session/update", { sessionId: "saved", update: { sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "old answer" }, _meta: { kiro: { replay: marked } },
    } })
    p.notify("session/update", { sessionId: "saved", update: { sessionUpdate: "session_info_update", _meta: { kiro: {
      kind: "turn_completion", replay: marked, elapsedTime: 10, promptTurnSummaries: [{ unit: "credit", usage: 99 }],
    } } } })
    p.reply(m.id, { modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions() })
    return true
  })
  await h.client.start()
  await h.client.loadSession("saved")
  expect(callback).not.toHaveBeenCalled()
  expect(onUpdate).not.toHaveBeenCalled()
  expect(h.client.getMetadata("saved")?.meteringUsage).toBeUndefined()
})

test("a missing v3 session falls back to a new session with ordered history", async () => {
  const h = harness()
  h.handle((m, p) => {
    if (m.method !== "session/load") return
    p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: `Session '${m.params.sessionId}' not found` } }) + "\n")
    return true
  })
  const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, sessionId: "saved", stall: { afterMs: 0 } })
  const result = await model.doStream({ headers: { "x-session-affinity": "missing-load" }, prompt: history })
  const parts = await collect(result.stream)
  expect(parts.some((part) => part.type === "finish")).toBe(true)
  const requests = h.processes[0]!.messages
  expect(requests.map((m) => m.method)).toEqual(["initialize", "session/load", "session/new", "session/prompt"])
  const sent = requests.at(-1)!.params.prompt[0].text
  expect(sent).toContain("User: Remember PELICAN-42")
  expect(sent).toContain("Assistant: I will remember it.")
  expect(sent.indexOf("Remember PELICAN-42")).toBeLessThan(sent.indexOf("What did I ask you to remember?"))
})

test.each([
  { code: -32603, message: "Session 'saved' not found" },
  { code: -32000, message: "Session 'other' not found" },
  { code: -32000, message: "Permission denied" },
])("v3 replaces unusable saved sessions after load errors (%j)", async (error) => {
  const h = harness()
  h.handle((m, p) => {
    if (m.method !== "session/load") return
    p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error }) + "\n")
    return true
  })
  const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, sessionId: "saved" })
  const parts = await collect((await model.doStream({ headers: { "x-session-affinity": "unrelated-load" }, prompt: history })).stream)
  expect(parts.some(part => part.type === "finish")).toBe(true)
  expect(h.processes[0]!.messages.some((m) => m.method === "session/new")).toBe(true)
})

test("v3 own-agent load failures replay on a replacement", async () => {
  const h = harness()
  h.handle((m, p) => {
    if (m.method !== "session/load") return
    p.notify("_kiro/customAgent/not_found", { sessionId: "saved", requestedAgent: h.client.getAgentName(), fallbackAgent: "vibe" })
    p.reply(m.id, { modes: { currentModeId: h.client.getAgentName() } })
    return true
  })
  const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, sessionId: "saved" })
  const parts = await collect((await model.doStream({ headers: { "x-session-affinity": "mode-load" }, prompt: history })).stream)
  expect(parts.some(part => part.type === "finish")).toBe(true)
  expect(h.processes[0]!.messages.some((m) => m.method === "session/new")).toBe(true)
  expect(h.processes[0]!.messages.find(m => m.method === "session/prompt").params.sessionId).not.toBe("saved")
})

test("v2 load parameters remain unchanged and v3 agentless loads are strict", () => {
  expect(v2Engine.loadParams("saved", "project", [], "agent")).toEqual({ sessionId: "saved", cwd: "project", mcpServers: [] })
  expect(v3Engine.loadParams("saved", "project", [])).toEqual({ sessionId: "saved", cwd: "project", mcpServers: [], _meta: { kiro: { requireExisting: true } } })
})

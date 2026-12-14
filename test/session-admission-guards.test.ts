import { expect } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { persistSession } from "../src/session-storage"
import { inlineAgentId } from "../src/kiro-engine"
import { activeCallFixture, deadline } from "./v3-call-fixture"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"
import { isolatedTests } from "./v3-contract-process"

const test = isolatedTests(import.meta.url)

test("history replay during native load cannot reach callbacks or metering", async () => {
  let host = 0, prompt = 0
  const h = v3Harness({ onUpdate() { host++ } })
  let release = () => {}
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    h.client.setPromptCallback(sessionId, () => { prompt++ })
    h.handle((message, process) => {
      if (message.method !== "session/load") return
      const mode = message.params._meta.kiro.modeId
      process.notify("session/update", { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "replayed answer" } } })
      process.notify("session/update", { sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "session_usage", credits: [{ unit: "credit", usage: 999 }] } } } })
      process.notify("session/update", { sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 99 } } } })
      release = () => {
        process.notify("_kiro/tools/didChange", { sessionId, tags: [] })
        process.reply(message.id, { sessionId, modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }, ...v3ConfigOptions()] })
      }
      return true
    })
    const loading = h.client.loadSession(sessionId)
    expect(h.client.sessionUsable(sessionId, "prompt")).toBe(false)
    expect(prompt).toBe(0)
    expect(host).toBe(0)
    expect(h.client.getMetadata(sessionId)).toBeUndefined()
    expect(h.client.getAllMetadata()).toEqual([])
    release()
    await loading
  } finally { release(); await h.dispose() }
})

test("an old result is refused after unregistering the lane and binding the next generation", async () => {
  const h = await activeCallFixture()
  const held = h.post("/tool/pending", { callId: "old", toolName: "echo", args: {}, laneId: h.path, laneGeneration: "turn" })
  try {
    await h.waitForCalls()
    h.server.getLaneRouter().unregister(h.session.sessionId)
    h.write("next")
    h.client.bindBridgeGeneration(h.session.sessionId, "next")
    h.server.resolveToolResult({ callId: "old", result: "OLD_SECRET" })
    expect(await (await deadline(held)).json()).toEqual({ status: "error", code: "TOOL_CANCELLED", error: "Tool execution was cancelled" })
    expect(h.server.hasRetiredCall("old")).toBe(true)
  } finally { await h.dispose(); await held.catch(() => {}) }
})

for (const engine of [undefined, "v2"] as const) test(`v3 refuses a matching-agent saved record tagged ${engine ?? "legacy"}`, async () => {
  const h = v3Harness()
  persistSession(h.cwd, "foreign", "conversation", inlineAgentId(h.client.getOptions()), engine)
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    for await (const _ of (await model.doStream({ headers: { "x-session-affinity": "conversation" }, prompt: [{ role: "user", content: [{ type: "text", text: "continue" }] }] })).stream) {}
    expect(h.processes.flatMap(process => process.messages).some(message => message.method === "session/load")).toBe(false)
  } finally { await h.dispose() }
})

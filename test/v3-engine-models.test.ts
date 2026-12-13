import { expect, test } from "bun:test"
import { listModels } from "../src/kiro-models"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Harness, v3ConfigOptions } from "./v3-fixtures"

test("v3 selects models through config options rather than legacy commands", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const session = await h.client.createSession()
    h.handle((m, p) => {
      if (m.method === "session/set_config_option") {
        p.reply(m.id, { configOptions: [{ id: "model", currentValue: m.params.value, options: [{ value: "model" }, { value: "other" }] }] })
        return true
      }
    })
    await h.client.setModel(session.sessionId, "other")
    expect(h.processes[0]!.messages.some(m => m.method === "session/set_config_option")).toBe(true)
    expect(h.processes[0]!.messages.some(m => m.method.startsWith("_kiro.dev/commands"))).toBe(false)
  } finally { await h.dispose() }
})

test("v3 normalizes model metadata and caches effort changes without legacy commands", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const session = await h.client.createSession()
    expect(session.models.availableModels.map(model => model.modelId)).toEqual(["model", "other"])
    expect(await h.client.requestEffortOptions(session.sessionId)).toEqual({ runtimeEfforts: ["low", "medium", "high"], baselineEffort: "medium" })
    h.handle((m, p) => {
      if (m.method !== "session/set_config_option") return
      p.reply(m.id, { configOptions: v3ConfigOptions(m.params.configId === "model" ? m.params.value : "model", m.params.configId === "effortLevel" ? m.params.value : "medium") })
      return true
    })
    await h.client.setEffort(session.sessionId, "low")
    await h.client.setEffort(session.sessionId, "low")
    expect((await h.client.requestEffortOptions(session.sessionId))?.baselineEffort).toBe("low")
    await h.client.setModel(session.sessionId, "other")
    expect(session.models.currentModelId).toBe("other")
    expect(await h.client.setEffort(session.sessionId, "high")).toEqual({ success: true, message: "" })
    expect(await h.client.requestEffortOptions(session.sessionId)).toBeUndefined()
    expect(h.processes[0]!.messages.filter(m => m.method === "session/set_config_option")).toHaveLength(2)
    expect(h.processes[0]!.messages.some(m => m.method.startsWith("_kiro.dev/commands"))).toBe(false)
  } finally { await h.dispose() }
})

test("v3 listModels uses a toolless inline session and closes it without setters or prompts", async () => {
  const h = v3Harness({ agent: undefined })
  try {
    const models = await listModels({ cwd: h.cwd, engine: "v3" })
    expect(models).toEqual([
      { modelId: "model", name: "Model", description: "A tool-capable model", runtimeEfforts: ["low", "medium", "high"], baselineEffort: "medium" },
      { modelId: "other", name: "Other", runtimeEfforts: [] },
    ])
    const messages = h.processes[0]!.messages
    for (const request of messages.filter(m => m.method === "session/new")) {
      expect(request.params.mcpServers).toEqual([])
      expect(request.params._meta.kiro.customAgents[0].tools).toEqual([])
      expect(request.params._meta.kiro.customAgents[0].prompt.trim().length).toBeGreaterThan(0)
    }
    expect(messages.filter(m => m.method === "session/close")).toHaveLength(messages.filter(m => m.method === "session/new").length)
    expect(messages.some(m => m.method === "session/prompt" || m.method === "session/set_config_option")).toBe(false)
  } finally { await h.dispose() }
})

test("the model validates even a matching unknown current id before prompting", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    h.handle((m, p) => {
      if (m.method !== "session/new") return
      const mode = m.params._meta.kiro.modeId
      p.notify("_kiro/tools/didChange", { sessionId: "unknown", tags: [] })
      p.reply(m.id, { sessionId: "unknown", modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }, ...v3ConfigOptions("unknown-model")] })
      return true
    })
    const model = new KiroACPLanguageModel("unknown-model", { client: h.client, stall: { afterMs: 0 } })
    await expect(model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })).rejects.toThrow("Unknown model")
    expect(h.processes[0]!.messages.some(m => m.method === "session/prompt" || m.method === "session/set_config_option")).toBe(false)
  } finally { await h.dispose() }
})

test("an unknown v3 model is refused before any setter or prompt is sent", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const session = await h.client.createSession()
    const before = h.processes[0]!.messages.length
    await expect(h.client.setModel(session.sessionId, "unknown-model")).rejects.toThrow("Unknown model")
    expect(h.processes[0]!.messages.slice(before)).toEqual([])
  } finally { await h.dispose() }
})

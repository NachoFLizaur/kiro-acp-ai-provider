import { expect, test } from "bun:test"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

test("a full pre-registration catalogue supersedes a placeholder reply", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    h.handle((m, p) => {
      if (m.method !== "session/new") return
      const mode = m.params._meta.kiro.modeId
      p.notify("session/update", { sessionId: "early", update: { sessionUpdate: "config_option_update", configOptions: v3ConfigOptions() } })
      p.notify("_kiro/tools/didChange", { sessionId: "early", tags: [] })
      p.reply(m.id, { sessionId: "early", modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }, { id: "model", currentValue: "model", options: [{ value: "model" }] }] })
      return true
    })
    const session = await h.client.createSession()
    await h.client.waitForModelOption(session.sessionId)
    expect(session.models.availableModels.map(model => model.modelId)).toEqual(["model", "other"])
  } finally { await h.dispose() }
})

test("an incomplete setter reply cannot claim a model change", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const session = await h.client.createSession()
    h.handle((m, p) => { if (m.method === "session/set_config_option") { p.reply(m.id, {}); return true } })
    await expect(h.client.setModel(session.sessionId, "other")).rejects.toThrow("missing configOptions")
    expect(session.models.currentModelId).toBe("model")
  } finally { await h.dispose() }
})

test("a foreign mode in an otherwise stale setter reply still fails closed", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const session = await h.client.createSession()
    h.handle((m, p) => {
      if (m.method !== "session/set_config_option") return
      p.notify("session/update", { sessionId: session.sessionId, update: { sessionUpdate: "config_option_update", configOptions: v3ConfigOptions("other") } })
      p.reply(m.id, { configOptions: [{ id: "mode", currentValue: "vibe" }, ...v3ConfigOptions("other")] })
      return true
    })
    await expect(h.client.setModel(session.sessionId, "other")).rejects.toThrow("agent mode changed")
    expect(h.client.sessionUsable(session.sessionId, "prompt")).toBe(false)
    expect(h.processes[0]!.messages.some(m => m.method === "session/prompt")).toBe(false)
  } finally { await h.dispose() }
})

test("mode invalidation wakes catalogue discovery and removes its listener", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const session = await h.client.createSession()
    h.processes[0]!.notify("session/update", { sessionId: session.sessionId, update: { sessionUpdate: "config_option_update", configOptions: [{ id: "model", currentValue: "model", options: [] }] } })
    const waiting = h.client.setModel(session.sessionId, "other")
    h.processes[0]!.notify("_kiro/customAgent/not_found", { sessionId: session.sessionId })
    await expect(waiting).rejects.toThrow("inline agent not found")
    expect(Reflect.get(h.client, "v3Sessions").listeners.size).toBe(0)
    expect(h.processes[0]!.messages.some(m => m.method === "session/set_config_option")).toBe(false)
  } finally { await h.dispose() }
})

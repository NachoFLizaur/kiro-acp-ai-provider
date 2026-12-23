import { expect, test } from "bun:test"
import { v3Harness } from "./v3-fixtures"

for (const event of ["not found", "foreign mode"]) test(`a late ${event} cancels, closes and forgets its session`, async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const session = await h.client.createSession()
    h.handle(m => m.method === "session/prompt")
    const pending = h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} }).catch(error => error)
    h.processes[0]!.notify(event === "not found" ? "_kiro/customAgent/not_found" : "session/update", event === "not found"
      ? { sessionId: session.sessionId, requestedAgent: session.modes.currentModeId, fallbackAgent: "vibe" }
      : { sessionId: session.sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
    await new Promise(resolve => setImmediate(resolve))
    const messages = h.processes[0]!.messages
    expect(messages.some(m => m.method === "session/close" && m.params.sessionId === session.sessionId)).toBe(true)
    expect(messages.some(m => m.method === "session/cancel" && m.params.sessionId === session.sessionId)).toBe(true)
    expect(await pending).toBeInstanceOf(Error)
    await expect(h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })).rejects.toThrow()
    expect(messages.filter(m => m.method === "session/prompt")).toHaveLength(1)
  } finally { await h.dispose() }
})

for (const method of ["session/new", "session/load"]) test(`not_found before ${method} registration is retained`, async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    h.handle((m, p) => {
      if (m.method !== method) return
      const sessionId = m.params.sessionId ?? "unregistered"
      const mode = m.params._meta.kiro.modeId
      p.notify("_kiro/customAgent/not_found", { sessionId, requestedAgent: mode, fallbackAgent: "vibe" })
      p.reply(m.id, { sessionId, modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }] })
      return true
    })
    await expect(method === "session/new" ? h.client.createSession() : h.client.loadSession("unregistered")).rejects.toThrow("inline agent not found")
    await new Promise(resolve => setImmediate(resolve))
    expect(h.processes[0]!.messages.some(m => m.method === "session/close" && m.params.sessionId === "unregistered")).toBe(true)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toEqual([])
  } finally { await h.dispose() }
})

test("an inline agent silently ignored into vibe fails closed without not_found", async () => {
  const h = v3Harness({ agent: undefined })
  try {
    await h.client.start()
    h.handle((m, p) => {
      if (m.method !== "session/new") return
      p.reply(m.id, { sessionId: "ignored", modes: { currentModeId: "vibe" }, configOptions: [{ id: "mode", currentValue: "vibe" }] })
      return true
    })
    await expect(h.client.createSession()).rejects.toThrow("session mode mismatch")
    expect(h.client.sessionUsable("ignored", "prompt")).toBe(false)
    expect(h.client.sessionUsable("ignored", "approve")).toBe(false)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toEqual([])
    expect(h.processes[0]!.messages.some(m => m.method === "session/close" && m.params.sessionId === "ignored")).toBe(true)
  } finally { await h.dispose() }
})

for (const [update, cause] of [
  [{ sessionUpdate: "current_mode_update", currentModeId: null }, "malformed-mode"],
  [{ sessionUpdate: "config_option_update", configOptions: null }, "malformed-config"],
  [{ sessionUpdate: "config_option_update", configOptions: [null] }, "malformed-config"],
  [{ sessionUpdate: "config_option_update", configOptions: [{ id: "mode", currentValue: "vibe" }] }, "foreign-mode"],
  [{ sessionUpdate: "config_option_update", configOptions: [{ id: "mode", currentValue: {} }] }, "malformed-config"],
  [null, "malformed-update"],
] as const) test(`security update ${JSON.stringify(update)} fails with ${cause}`, async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const session = await h.client.createSession()
    h.handle(m => m.method === "session/prompt")
    const pending = h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} }).catch(error => error)
    h.processes[0]!.notify("session/update", { sessionId: session.sessionId, update })
    expect((await pending).modeCause).toBe(cause)
    await new Promise(resolve => setImmediate(resolve))
    expect(h.client.getSessionGeneration(session.sessionId)).toBeUndefined()
    expect(h.client.sessionUsable(session.sessionId, "approve")).toBe(false)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toHaveLength(1)
    expect(h.processes[0]!.messages.filter(m => m.result?.outcome?.optionId === "accept")).toEqual([])
    expect(h.processes[0]!.messages.some(m => m.method === "session/close" && m.params.sessionId === session.sessionId)).toBe(true)
  } finally { await h.dispose() }
})

test("not_found is fatal for a toolless inline agent too", async () => {
  const h = v3Harness({ agent: undefined })
  try {
    await h.client.start()
    const session = await h.client.createSession()
    h.processes[0]!.notify("_kiro/customAgent/not_found", { sessionId: session.sessionId, requestedAgent: session.modes.currentModeId })
    await new Promise(resolve => setImmediate(resolve))
    expect(h.client.sessionUsable(session.sessionId, "prompt")).toBe(false)
    expect(h.client.sessionUsable(session.sessionId, "approve")).toBe(false)
    expect(h.client.getSessionGeneration(session.sessionId)).toBeUndefined()
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toEqual([])
    expect(h.processes[0]!.messages.filter(m => m.result?.outcome?.optionId === "accept")).toEqual([])
  } finally { await h.dispose() }
})

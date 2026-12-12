import { expect, test } from "bun:test"
import { KiroModeError } from "../src/kiro-engine"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

test("an unsafe resident session cannot be revived by public load", async () => {
  const h = v3Harness()
  h.handle((m, p) => {
    if (m.method !== "session/load") return
    p.reply(m.id, { modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions() })
    return true
  })
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    h.processes[0]!.notify("session/update", { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
    await expect(h.client.loadSession(sessionId)).rejects.toBeInstanceOf(KiroModeError)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/load")).toHaveLength(0)
    expect(h.client.getResidentSession(sessionId)).toBeUndefined()
  } finally { await h.dispose() }
})

test("a not-found mode signal cannot be ignored during initial load", async () => {
  const h = v3Harness()
  h.handle((m, p) => {
    if (m.method !== "session/load") return
    p.notify("_kiro/customAgent/not_found", { sessionId: "saved", requestedAgent: "other-client-agent", fallbackAgent: "vibe" })
    p.reply(m.id, { modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions() })
    return true
  })
  try {
    await h.client.start()
    await expect(h.client.loadSession("saved")).rejects.toBeInstanceOf(KiroModeError)
    expect(h.client.getResidentSession("saved")).toBeUndefined()
  } finally { await h.dispose() }
})

for (const mode of ["vibe", undefined]) test(`a load reply without our mode is abandoned instead of repaired: ${mode}`, async () => {
  const h = v3Harness()
  h.handle((m, p) => {
    if (m.method === "session/load") {
      p.reply(m.id, { modes: mode ? { currentModeId: mode } : undefined, configOptions: v3ConfigOptions() })
      return true
    }
    if (m.method === "session/set_mode") { p.reply(m.id, { currentModeId: h.client.getAgentName() }); return true }
  })
  try {
    await h.client.start()
    await expect(h.client.loadSession("saved")).rejects.toBeInstanceOf(KiroModeError)
    expect(h.client.getResidentSession("saved")).toBeUndefined()
    expect(h.processes[0]!.messages.filter(m => m.method === "session/set_mode")).toHaveLength(0)
  } finally { await h.dispose() }
})

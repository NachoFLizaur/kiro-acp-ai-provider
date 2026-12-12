import { expect, test } from "bun:test"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

test("late and foreign notifications cannot repopulate retired session state", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    await h.client.abandonSession(sessionId)
    for (const id of [sessionId, "foreign"]) {
      const p = h.processes[0]!
      p.notify("session/update", { sessionId: id, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
      p.notify("_kiro/customAgent/not_found", { sessionId: id, requestedAgent: h.client.getAgentName() })
      p.notify("session/update", { sessionId: id, update: { sessionUpdate: "config_option_update", configOptions: v3ConfigOptions() } })
      p.notify("_kiro/tools/didChange", { sessionId: id, tags: [] })
      for (const kiro of [
        { kind: "session_usage", credits: [{ unit: "credit", usage: 1 }] },
        { kind: "context_usage", usagePercentage: 50 },
      ]) p.notify("session/update", { sessionId: id, update: { sessionUpdate: "session_info_update", _meta: { kiro } } })
      for (const name of ["sessionSafety", "configUpdates", "sessionTools", "sessionToolTags", "sessionUsage", "metadata"]) {
        expect(Reflect.get(h.client, name).has(id)).toBe(false)
      }
    }
    expect(h.processes[0]!.messages.filter(m => m.method === "session/set_mode")).toHaveLength(0)
  } finally { await h.dispose() }
})

test("explicit confirmation targets only the requested session", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const a = await h.client.createSession(), b = await h.client.createSession()
    h.processes[0]!.notify("session/update", { sessionId: a.sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
    const writes = Reflect.get(h.client, "agentConfigPath")
    const { statSync } = await import("node:fs")
    const before = statSync(writes).mtimeMs
    h.handle((m, p) => { if (m.method === "session/set_mode") { p.reply(m.id, { currentModeId: h.client.getAgentName() }); return true } })
    await h.client.setMode(b.sessionId, h.client.getAgentName()!)
    expect(statSync(writes).mtimeMs).toBe(before)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/set_mode").map(m => m.params.sessionId)).toEqual([b.sessionId])
  } finally { await h.dispose() }
})

test("foreign pre-registration notifications do not refuse unrelated sessions", async () => {
  const h = v3Harness()
  h.handle((m, p) => {
    if (m.method !== "session/new") return
    for (let i = 0; i < 200; i++) p.notify("_kiro/customAgent/not_found", { sessionId: `foreign-${i}` })
    p.reply(m.id, { sessionId: "new", modes: { currentModeId: h.client.getAgentName() } })
    return true
  })
  try {
    await h.client.start()
    expect((await h.client.createSession()).sessionId).toBe("new")
    expect(Reflect.get(h.client, "sessionSafety").size).toBe(1)
    expect(Reflect.get(h.client, "newSessionNotifications").size).toBe(0)
  } finally { await h.dispose() }
})

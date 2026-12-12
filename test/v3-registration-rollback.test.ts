import { expect } from "bun:test"
import { virtualTest as test } from "./v3-virtual-time"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

test("rejected creations roll back their state without touching a sibling", async () => {
  const h = v3Harness()
  const timers: Array<ReturnType<typeof setTimeout>> = []
  try {
    await h.client.start()
    const sibling = await h.client.createSession()
    let attempt = 0
    const names = ["sessions", "ownedSessions", "sessionMcpEntries", "sessionSafety", "configUpdates", "sessionTools", "sessionToolTags", "metadata", "sessionUsage", "loadingSessions"]
    const sizes = names.map(name => Reflect.get(h.client, name).size)
    h.handle((m, p) => {
      if (m.method !== "session/new") return
      const sessionId = `rejected-${++attempt}`
      p.notify("session/update", { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
      p.reply(m.id, { sessionId, modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions() })
      timers.push(setTimeout(() => p.notify("_kiro/policy/changed", {}), 1))
      return true
    })
    for (let i = 0; i < 8; i++) await expect(h.client.createSession()).rejects.toBeInstanceOf(Error)
    for (let i = 0; i < names.length; i++) expect(Reflect.get(h.client, names[i]!).size).toBe(sizes[i])
    expect(Reflect.get(h.client, "newSessionNotifications").size).toBe(0)
    expect(Reflect.get(h.client, "newSessionRegistrations")?.size ?? 0).toBe(0)
    expect(h.client.getResidentSession(sibling.sessionId)).toBe(sibling)
  } finally { for (const timer of timers) clearTimeout(timer); await h.dispose() }
})

test("a rejected duplicate response cannot roll back a registered sibling", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const sibling = await h.client.createSessionWithToolsPath(h.client.createSessionToolsFilePath("sibling"))
    const entries = Reflect.get(h.client, "sessionMcpEntries").get(sibling.sessionId)
    h.handle((m, p) => {
      if (m.method !== "session/new") return
      p.reply(m.id, { sessionId: sibling.sessionId, modes: { currentModeId: "vibe" }, configOptions: v3ConfigOptions() })
      return true
    })
    await expect(h.client.createSession()).rejects.toBeInstanceOf(Error)
    expect(h.client.getResidentSession(sibling.sessionId)).toBe(sibling)
    expect(Reflect.get(h.client, "sessionMcpEntries").get(sibling.sessionId)).toBe(entries)
    await expect(h.client.prompt({ sessionId: sibling.sessionId, prompt: [], onUpdate() {} })).resolves.toEqual({ stopReason: "end_turn" })
  } finally { await h.dispose() }
})

import { expect, test } from "bun:test"
import { v3Harness } from "./v3-fixtures"

test("unowned metadata and sessionless history notifications cannot mutate an owned session", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const session = await h.client.createSession()
    h.client.acknowledgeInstructionDelivery(h.client.openInstructionDelivery(session.sessionId, "instructions"), "end_turn")
    h.processes[0]!.notify("_kiro.dev/metadata", { sessionId: "foreign", contextUsagePercentage: 99 })
    h.processes[0]!.notify("_kiro.dev/clear/status", {})
    expect(h.client.getMetadata("foreign")).toBeUndefined()
    expect(h.client.needsInstructions(session.sessionId, "instructions")).toBe(false)
    expect(h.client.sessionUsable(session.sessionId, "prompt")).toBe(true)
  } finally { await h.dispose() }
})

test("broadcast state is observer-only and MCP snapshots expose only the scoped own server", async () => {
  const observed: Array<{ method: string; params: any }> = []
  const updates: unknown[] = []
  const h = v3Harness({ onExtension: (method, params) => observed.push({ method, params }), onUpdate: (_id, update) => updates.push(update) })
  try {
    await h.client.start()
    const a = await h.client.createSessionWithToolsPath(h.client.createSessionToolsFilePath("a"))
    const b = await h.client.createSessionWithToolsPath(h.client.createSessionToolsFilePath("b"))
    const entries = Reflect.get(h.client, "sessionMcpEntries")
    const ownA = entries.get(a.sessionId)[0].name, ownB = entries.get(b.sessionId)[0].name
    for (const session of [a, b]) h.client.acknowledgeInstructionDelivery(h.client.openInstructionDelivery(session.sessionId, "instructions"), "end_turn")
    for (const method of ["_kiro/policy/changed", "_kiro/sessions/changed"]) h.processes[0]!.notify(method, { sessionId: a.sessionId, currentModeId: "vibe" })
    h.processes[0]!.notify("session/update", { sessionId: a.sessionId, update: {
      sessionUpdate: "session_info_update", _meta: { kiro: { kind: "display_error", message: `MCP ${ownB} failed` } },
    } })
    h.processes[0]!.notify("_kiro/mcp/status", { sessionId: a.sessionId, servers: [{ name: ownB, status: "failed" }, { name: ownA, status: "connected" }] })
    expect(observed.at(-1)?.params.servers).toEqual([{ name: ownA, status: "connected" }])
    h.processes[0]!.notify("_kiro/mcp/status", { sessionId: b.sessionId, servers: [{ name: ownA, status: "failed" }] })
    expect(observed.at(-1)?.params.servers).toEqual([])
    h.processes[0]!.notify("session/update", { update: { sessionUpdate: "agent_message_chunk", content: { text: "unscoped" } } })
    expect(observed.at(-1)?.method).toBe("session/update")
    expect(updates).toEqual([])
    for (const session of [a, b]) {
      expect(h.client.sessionUsable(session.sessionId, "prompt")).toBe(true)
      expect(h.client.needsInstructions(session.sessionId, "instructions")).toBe(false)
    }
    expect(h.processes[0]!.messages.filter(m => m.method === "session/close" && [a.sessionId, b.sessionId].includes(m.params.sessionId))).toEqual([])
  } finally { await h.dispose() }
})

test("a malformed owned notification closes only its own session", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const a = await h.client.createSession(), b = await h.client.createSession()
    h.processes[0]!.notify("session/update", { sessionId: a.sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: 1 } })
    await new Promise(resolve => setImmediate(resolve))
    expect(h.client.getResidentSession(a.sessionId)).toBeUndefined()
    expect(h.client.getResidentSession(b.sessionId)).toBe(b)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/close" && m.params.sessionId === b.sessionId)).toEqual([])
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toEqual([])
  } finally { await h.dispose() }
})

test("a duplicate creation reply cannot close an already registered sibling", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const sibling = await h.client.createSession()
    h.handle((m, p) => {
      if (m.method === "session/new") {
        p.reply(m.id, { sessionId: sibling.sessionId, modes: { currentModeId: "vibe" } })
        return true
      }
    })
    await expect(h.client.createSession()).rejects.toThrow()
    expect(h.client.getResidentSession(sibling.sessionId)).toBe(sibling)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/close" && m.params.sessionId === sibling.sessionId)).toEqual([])
  } finally { await h.dispose() }
})

import { expect, test } from "bun:test"
import { v3Harness } from "./v3-fixtures"

test("an agentless mode-switch error does not poison its session", async () => {
  const h = v3Harness({ agent: undefined })
  let switches = 0
  h.handle((m, p) => {
    if (m.method !== "session/set_mode") return
    if (++switches === 1) p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Unknown mode" } }) + "\n")
    else p.reply(m.id, { currentModeId: "vibe" })
    return true
  })
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    await expect(h.client.setMode(sessionId, "unknown")).rejects.toMatchObject({ code: -32602 })
    await expect(h.client.prompt({ sessionId, prompt: [], onUpdate() {} })).resolves.toEqual({ stopReason: "end_turn" })
    await h.client.setMode(sessionId, "vibe")
    await h.client.prompt({ sessionId, prompt: [], onUpdate() {} })
    expect(h.client.sessionUsable(sessionId, "tool")).toBe(false)
    expect(h.client.sessionUsable(sessionId, "approve")).toBe(false)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toHaveLength(2)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/new")).toHaveLength(1)
  } finally { await h.dispose() }
})

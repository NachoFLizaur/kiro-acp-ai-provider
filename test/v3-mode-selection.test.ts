import { expect, test } from "bun:test"
import { v3Harness } from "./v3-fixtures"

for (const agent of [undefined, "code"]) test(`foreign public mode selection is refused without poisoning the own mode: ${agent}`, async () => {
  const h = v3Harness({ agent })
  try {
    await h.client.start()
    const session = await h.client.createSession()
    h.handle((m, p) => {
      if (m.method === "session/set_mode") { p.reply(m.id, {}); return true }
    })
    await expect(h.client.setMode(session.sessionId, "vibe")).rejects.toThrow("foreign mode selection")
    expect(h.processes[0]!.messages.filter(m => m.method === "session/set_mode")).toEqual([])
    await h.client.setMode(session.sessionId, session.modes.currentModeId)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/set_mode")).toHaveLength(1)
    expect(await h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })).toEqual({ stopReason: "end_turn" })
  } finally { await h.dispose() }
})

test("a busy prompt is refused locally without replacing the waiting turn", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    h.handle(m => m.method === "session/prompt")
    const first = h.client.prompt({ sessionId, prompt: [], onUpdate() {} })
    await expect(h.client.prompt({ sessionId, prompt: [], onUpdate() {} })).rejects.toThrow("Prompt already in progress")
    const prompts = h.processes[0]!.messages.filter(m => m.method === "session/prompt")
    expect(prompts).toHaveLength(1)
    h.processes[0]!.reply(prompts[0].id, { stopReason: "end_turn" })
    await expect(first).resolves.toEqual({ stopReason: "end_turn" })
  } finally { await h.dispose() }
})

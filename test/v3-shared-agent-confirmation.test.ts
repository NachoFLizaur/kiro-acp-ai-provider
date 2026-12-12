import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { v3Harness } from "./v3-fixtures"

for (const target of ["resident", "new-conversation"]) test(`detecting a shared profile edit invalidates every session via ${target}`, async () => {
  const h = v3Harness()
  h.handle((m, p) => {
    if (m.method !== "session/set_mode") return
    p.reply(m.id, { currentModeId: h.client.getAgentName() })
    return true
  })
  try {
    await h.client.start()
    const a = await h.client.createSession(), b = await h.client.createSession()
    writeFileSync(join(h.cwd, ".kiro", "agents", `${h.client.getAgentName()}.json`), "{}")
    const preparing = (target === "resident" ? h.client.loadSession(a.sessionId) : h.client.createSession()).catch(error => error)
    queueMicrotask(() => h.processes[0]!.notify("_kiro/policy/changed", {}))
    await preparing
    expect(h.client.getResidentSession(b.sessionId)).toBeUndefined()
    await expect(h.client.prompt({ sessionId: b.sessionId, prompt: [], onUpdate() {} })).rejects.toBeInstanceOf(Error)
    await expect(h.client.setMode(b.sessionId, h.client.getAgentName()!)).rejects.toBeInstanceOf(Error)
    await h.client.abandonSession(b.sessionId)
    expect(h.client.sessionUsable(b.sessionId, "prompt")).toBe(false)
    expect(h.client.sessionUsable(a.sessionId, "prompt")).toBe(false)
    const fresh = await h.client.createSession()
    await h.client.prompt({ sessionId: fresh.sessionId, prompt: [], onUpdate() {} })
    const prompts = h.processes[0]!.messages.filter(m => m.method === "session/prompt")
    expect(prompts.map(m => m.params.sessionId)).toEqual([fresh.sessionId])
  } finally { await h.dispose() }
})

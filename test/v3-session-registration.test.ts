import { expect, test } from "bun:test"
import { v3Harness } from "./v3-fixtures"

const settle = () => new Promise(resolve => setImmediate(resolve))
const frame = (method: string, params: unknown) => JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n"

for (const operation of ["new", "load"]) test(`a session retired in the batch that made it ready is not returned: ${operation}`, async () => {
  const h = v3Harness({ agent: undefined })
  try {
    await h.client.start()
    const sessionId = operation === "load" ? (await h.client.createSession()).sessionId : "retired"
    h.handle((m, p) => {
      if (m.method !== `session/${operation}`) return
      const mode = m.params._meta.kiro.modeId
      p.reply(m.id, { sessionId, modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }] })
      return true
    })
    const opening = (operation === "load" ? h.client.loadSession(sessionId) : h.client.createSession()).catch(error => error)
    await settle(); await settle()
    h.processes[0]!.stdout.write(
      frame("_kiro/tools/didChange", { sessionId, tags: [] }) +
      frame("session/update", { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
    )
    const result = await opening
    expect(result).toBeInstanceOf(Error)
    expect(h.client.sessionUsable(sessionId, "prompt")).toBe(false)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/close" && m.params.sessionId === sessionId)).toHaveLength(1)
  } finally { await h.dispose() }
})

for (const operation of ["new", "load"]) test(`a session that became ready in output read before the process exited is returned: ${operation}`, async () => {
  const h = v3Harness({ agent: undefined })
  try {
    await h.client.start()
    const sessionId = operation === "load" ? (await h.client.createSession()).sessionId : "drained"
    h.handle((m, p) => {
      if (m.method !== `session/${operation}`) return
      const mode = m.params._meta.kiro.modeId
      const result = { sessionId, modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }] }
      p.stdout.write(
        JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\n" +
        frame("_kiro/unrelated", {}).repeat(100) +
        frame("_kiro/tools/didChange", { sessionId, tags: [] })
      )
      p.exit(1)
      return true
    })
    const session = await (operation === "load" ? h.client.loadSession(sessionId) : h.client.createSession())
    expect(session.sessionId).toBe(sessionId)
    expect(h.client.sessionUsable(sessionId, "prompt")).toBe(false)
    await expect(h.client.prompt({ sessionId, prompt: [], onUpdate() {} })).rejects.toThrow("not running")
  } finally { await h.dispose() }
})

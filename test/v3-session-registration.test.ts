import { expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { readFileSync, writeFileSync } from "node:fs"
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

test("a refused second load leaves the tools file of the first one untouched", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const [own, first, second] = ["own", "first", "second"].map(name => {
      const path = h.client.createSessionToolsFilePath(name)
      writeFileSync(path, JSON.stringify({ tools: [{ name }] }))
      return path
    }) as [string, string, string]
    const { sessionId } = await h.client.createSessionWithToolsPath(own)
    const loading = h.client.loadSession(sessionId, first)
    await expect(h.client.loadSession(sessionId, second)).rejects.toThrow("superseded")
    expect(JSON.parse(readFileSync(own, "utf8")).tools).toEqual([{ name: "first" }])
    await loading
    expect(h.client.sessionUsable(sessionId, "tool")).toBe(true)
  } finally { await h.dispose() }
})

test("a load whose tools file cannot be written leaves the session ready", async () => {
  const h = v3Harness()
  let rename: ReturnType<typeof spyOn> | undefined
  try {
    await h.client.start()
    const own = h.client.createSessionToolsFilePath("own"), next = h.client.createSessionToolsFilePath("next")
    writeFileSync(own, "{}"); writeFileSync(next, "{}")
    const { sessionId } = await h.client.createSessionWithToolsPath(own)
    rename = spyOn(fs, "renameSync").mockImplementation(() => { throw new Error("disk full") })
    await expect(h.client.loadSession(sessionId, next)).rejects.toThrow("disk full")
    rename.mockRestore()
    expect(h.client.sessionUsable(sessionId, "tool")).toBe(true)
    await h.client.loadSession(sessionId, next)
    expect(h.client.sessionUsable(sessionId, "tool")).toBe(true)
  } finally { rename?.mockRestore(); await h.dispose() }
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

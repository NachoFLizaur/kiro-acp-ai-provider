import { expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { v3Harness } from "./v3-fixtures"

test("an edited agent is rewritten and its resident session abandoned", async () => {
  const h = v3Harness()
  h.handle((m, p) => {
    if (m.method !== "session/set_mode") return
    p.reply(m.id, { currentModeId: h.client.getAgentName() })
    return true
  })
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    const path = join(h.cwd, ".kiro", "agents", `${h.client.getAgentName()}.json`)
    const original = readFileSync(path, "utf8")
    writeFileSync(path, JSON.stringify({ name: h.client.getAgentName(), tools: ["*"] }))
    expect(await h.client.repairAgentMode(sessionId)).toBe(false)
    expect(readFileSync(path, "utf8")).toBe(original)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/set_mode")).toHaveLength(0)
    await expect(h.client.prompt({ sessionId, prompt: [], onUpdate() {} })).rejects.toBeInstanceOf(Error)
    const replacement = await h.client.createSession()
    await h.client.prompt({ sessionId: replacement.sessionId, prompt: [], onUpdate() {} })
  } finally { await h.dispose() }
})

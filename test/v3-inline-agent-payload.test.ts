import { expect, test } from "bun:test"
import { ACPClient } from "../src/acp-client"
import { v3Harness } from "./v3-fixtures"

for (const agent of [undefined, "code"]) test(`every new and load carries a stable restricted agent: ${agent}`, async () => {
  const h = v3Harness({ agent, agentPrompt: " " })
  try {
    await h.client.start()
    const session = agent
      ? await h.client.createSessionWithToolsPath(h.client.createSessionToolsFilePath("tools"))
      : await h.client.createSession()
    await h.client.loadSession(session.sessionId)
    const requests = h.processes[0]!.messages.filter(m => m.method === "session/new" || m.method === "session/load")
    expect(requests.length).toBeGreaterThanOrEqual(3)
    for (const request of requests) {
      const kiro = request.params._meta.kiro
      const inline = kiro.customAgents[0]
      expect(inline.id).toBe(kiro.modeId)
      expect(inline.prompt.trim().length).toBeGreaterThan(0)
      expect(inline.includeMcpJson).toBe(false)
      expect(inline.mcpServers).toEqual({})
      expect(inline.tools).toEqual(request.params.mcpServers.map((server: any) => `@${server.name}`))
      expect(inline.permissions.rules).toEqual(
        ["builtin", "fs_read", "fs_write", "shell", "web_fetch", "web_search", "subagent", "skill", "power", "context"].map(capability => ({ capability, effect: "deny" }))
      )
      if (request.method === "session/load") expect(kiro.requireExisting).toBe(true)
    }
    const saved = requests.at(-1).params._meta.kiro.modeId
    const other = new ACPClient({ cwd: h.cwd, engine: "v3", agent })
    try {
      await other.start()
      expect((await other.createSession()).modes.currentModeId).toBe(saved)
    } finally { await other.stop() }
    await h.client.stop()
    await h.client.start()
    const again = await h.client.createSession()
    expect(again.modes.currentModeId).toBe(saved)
  } finally { await h.dispose() }
})

test("configured instructions are sent inline without trimming their bytes", async () => {
  const prompt = "  Follow the host's instructions.\n"
  const h = v3Harness({ agentPrompt: prompt })
  try {
    await h.client.start()
    await h.client.createSession()
    expect(h.processes[0]!.messages.filter(m => m.method === "session/new").at(-1).params._meta.kiro.customAgents[0].prompt).toBe(prompt)
  } finally { await h.dispose() }
})

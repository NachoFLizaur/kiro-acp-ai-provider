import { expect, test } from "bun:test"
import { existsSync, writeFileSync } from "node:fs"
import { KiroBridgeError } from "../src/kiro-engine"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

for (const own of [true, false]) test(`bridge failure before a load reply invalidates only its own confirmation: ${own}`, async () => {
  const h = v3Harness()
  h.handle((m, p) => {
    if (m.method !== "session/load") return
    p.notify("_kiro/mcp/status", { sessionId: "saved", servers: [{ name: own ? m.params.mcpServers[0].name : "foreign", status: "failed" }] })
    p.reply(m.id, { modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions() })
    return true
  })
  try {
    await h.client.start()
    const path = h.client.createSessionToolsFilePath("load-bridge")
    writeFileSync(path, "{}")
    if (own) {
      await expect(h.client.loadSession("saved", path)).rejects.toBeInstanceOf(KiroBridgeError)
      expect(h.client.getResidentSession("saved")).toBeUndefined()
      expect(existsSync(path)).toBe(false)
    } else {
      await h.client.loadSession("saved", path)
      expect(h.client.sessionUsable("saved", "prompt")).toBe(true)
      expect(existsSync(path)).toBe(true)
    }
  } finally { await h.dispose() }
})

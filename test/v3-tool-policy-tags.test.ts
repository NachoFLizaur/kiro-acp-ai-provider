import { expect, test } from "bun:test"
import { v3Harness } from "./v3-fixtures"

for (const tags of ["foreign", "same prefix", "unknown source", "builtin", "malformed"]) test(`the initial ${tags} observation is retained before registration`, async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    h.handle((m, p) => {
      if (m.method !== "session/new") return
      const own = m.params.mcpServers[0].name, mode = m.params._meta.kiro.modeId
      p.notify("_kiro/tools/didChange", { sessionId: "unsafe", tags: tags === "foreign" ? ["@other/echo"]
        : tags === "same prefix" ? [`@${own}-evil/echo`]
        : tags === "unknown source" ? [{ tag: `@${own}/echo`, source: "future" }]
        : tags === "builtin" ? [{ tag: "read", source: "builtin" }] : [{}],
      })
      p.reply(m.id, { sessionId: "unsafe", modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }] })
      return true
    })
    await expect(h.client.createSessionWithToolsPath(h.client.createSessionToolsFilePath("unsafe"))).rejects.toThrow("Kiro did not activate the configured agent mode")
    expect(h.client.sessionUsable("unsafe", "prompt")).toBe(false)
    expect(h.client.sessionUsable("unsafe", "approve")).toBe(false)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toEqual([])
    expect(h.processes[0]!.messages.filter(m => m.result?.outcome?.optionId === "accept")).toEqual([])
    expect(h.processes[0]!.messages.some(m => m.method === "session/close" && m.params.sessionId === "unsafe")).toBe(true)
  } finally { await h.dispose() }
})

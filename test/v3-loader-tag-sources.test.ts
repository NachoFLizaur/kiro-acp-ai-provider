import { expect, test } from "bun:test"
import { v3Harness } from "./v3-fixtures"

for (const tag of ["load_resource", "tool_call"]) for (const source of ["builtin", "foreign", "future", "system", "mcp", undefined, null]) {
  test(`loader ${tag} accepts only builtin source: ${String(source)}`, async () => {
    const h = v3Harness()
    try {
      await h.client.start()
      const session = await h.client.createSessionWithToolsPath(h.client.createSessionToolsFilePath("loader"))
      const own = Reflect.get(h.client, "sessionMcpEntries").get(session.sessionId)[0].name
      h.processes[0]!.notify("_kiro/tools/didChange", { sessionId: session.sessionId, tags: [
        { tag: `@${own}/echo`, source: "mcp" }, { tag, ...(source === undefined ? {} : { source }) },
      ] })
      const prompt = h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })
      if (source === "builtin") await expect(prompt).resolves.toEqual({ stopReason: "end_turn" })
      else await expect(prompt).rejects.toThrow("Kiro did not activate the configured agent mode")
      expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toHaveLength(source === "builtin" ? 1 : 0)
      expect(h.processes[0]!.messages.filter(m => m.result?.outcome?.optionId === "accept")).toEqual([])
    } finally { await h.dispose() }
  })
}

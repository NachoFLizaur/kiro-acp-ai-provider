import { expect, spyOn, test } from "bun:test"
import { v3Harness } from "./v3-fixtures"

for (const engine of ["v2", "v3"] as const) test(`${engine}: a throwing onPermission is reported once and cancels every request`, async () => {
  const warning = spyOn(console, "warn").mockImplementation(() => {})
  const h = v3Harness({ engine, onPermission() { throw new Error("secret text") } })
  try {
    await h.client.start()
    const path = h.client.createSessionToolsFilePath("tools")
    await Bun.write(path, JSON.stringify({ tools: [], cwd: h.cwd }))
    const { sessionId } = await h.client.createSessionWithToolsPath(path), kiro = h.processes.at(-1)!
    // v3 asks the host only for its own bridge; v2 approves that bridge itself.
    const serverName = Reflect.get(h.client, "sessionMcpEntries").get(sessionId)[0].name
    for (const id of [900, 901]) Reflect.get(h.client, "handleLine").call(h.client, JSON.stringify({ jsonrpc: "2.0", id, method: "session/request_permission", params: {
      sessionId, toolCall: { toolCallId: `call-${id}` }, options: [{ optionId: "accept", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }],
      ...(engine === "v3" ? { _meta: { kiro: { mcpTool: { identity: { serverName } } } } } : {}),
    } }))
    for (const id of [900, 901]) {
      while (!kiro.messages.some(message => message.id === id)) await new Promise(setImmediate)
      expect(kiro.messages.find(message => message.id === id)?.result).toEqual({ outcome: { outcome: "cancelled" } })
    }
    const reports = warning.mock.calls.map(call => String(call[0])).filter(text => text.includes("onPermission"))
    expect(reports).toHaveLength(1)
    expect(reports[0]).not.toContain("secret text")
  } finally { await h.dispose(); warning.mockRestore() }
})

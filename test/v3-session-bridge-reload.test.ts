import { expect, test } from "bun:test"
import { join } from "node:path"
import { v3Harness } from "./v3-fixtures"

for (const engine of ["v2", "v3"] as const) test(`a load restates the session's tools file with the current bridge path: ${engine}`, async () => {
  const h = v3Harness({ engine })
  try {
    await h.client.start()
    const tools = h.client.createSessionToolsFilePath("own"), moved = join(h.cwd, "moved", "mcp-bridge.mjs")
    const { sessionId } = await h.client.createSessionWithToolsPath(tools)
    Reflect.set(h.client, "resolveBridgePath", () => moved)
    await h.client.loadSession(sessionId)
    const wire = h.processes[0]!.messages, load = wire.find(m => m.method === "session/load").params.mcpServers
    const created = wire.find(m => m.method === "session/new" && m.params.mcpServers.length).params.mcpServers
    expect(load).toHaveLength(1)
    expect(load[0].name).toBe(created[0].name)
    expect(load[0].args).toContain(moved)
    expect(load[0].args[load[0].args.indexOf("--tools") + 1]).toBe(tools)
    expect(load[0].args).not.toContain(join(h.cwd, "mcp-bridge.mjs"))
  } finally { await h.dispose() }
})

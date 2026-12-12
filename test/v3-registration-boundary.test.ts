import { expect, test } from "bun:test"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

for (const kind of ["mode", "config", "agent", "tools", "bridge"]) test(`new-session reply cannot hide a following security update: ${kind}`, async () => {
  const h = v3Harness()
  let server = ""
  h.handle((m, p) => {
    if (m.method !== "session/new") return
    server = m.params.mcpServers[0].name
    const update = kind === "mode" ? { method: "session/update", params: { update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } } }
      : kind === "config" ? { method: "session/update", params: { update: { sessionUpdate: "config_option_update", configOptions: [{ id: "mode", currentValue: "vibe", options: [] }] } } }
      : kind === "agent" ? { method: "_kiro/customAgent/not_found", params: { requestedAgent: h.client.getAgentName() } }
      : kind === "tools" ? { method: "_kiro/tools/didChange", params: { tags: [{ tag: "@foreign/shell", source: "mcp" }] } }
      : { method: "_kiro/mcp/status", params: { servers: [{ name: server, status: "failed" }] } }
    p.stdout.write([
      { jsonrpc: "2.0", id: m.id, result: { sessionId: "created", modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions() } },
      { jsonrpc: "2.0", ...update, params: { ...update.params, sessionId: "created" } },
    ].map(value => JSON.stringify(value) + "\n").join(""))
    return true
  })
  try {
    await h.client.start()
    const created = await h.client.createSessionWithToolsPath(h.client.createSessionToolsFilePath("registration")).catch(error => error)
    const prompt = await h.client.prompt({ sessionId: "created", prompt: [], onUpdate() {} }).catch(error => error)
    h.processes[0]!.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 900, method: "session/request_permission", params: {
      sessionId: "created", toolCall: { toolCallId: "call" }, options: [{ optionId: "accept", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }],
      _meta: { kiro: { mcpTool: { identity: { serverName: server } } } },
    } }) + "\n")
    expect(created).toBeInstanceOf(Error)
    expect(prompt).toBeInstanceOf(Error)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toHaveLength(0)
    expect(h.processes[0]!.messages.find(m => m.id === 900)?.result?.outcome?.optionId).not.toBe("accept")
  } finally { await h.dispose() }
})

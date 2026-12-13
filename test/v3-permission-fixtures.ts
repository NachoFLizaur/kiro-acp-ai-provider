import type { ACPClientOptions } from "../src/acp-client"
import { v3Harness } from "./v3-fixtures"

export async function permissionFixture(options: Partial<ACPClientOptions> = {}) {
  const h = v3Harness(options)
  try {
    await h.client.start()
    const session = await h.client.createSessionWithToolsPath(h.client.createSessionToolsFilePath("permission"))
    const own = Reflect.get(h.client, "sessionMcpEntries").get(session.sessionId)[0]?.name ?? "unbound"
    const request = { sessionId: session.sessionId, toolCall: { toolCallId: "call", title: `@${own}/echo` },
      options: [{ optionId: "accept", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }],
      _meta: { kiro: { mcpTool: { version: 1, identity: { serverName: own, toolName: "echo" } } } },
    }
    let nextId = 900
    return { ...h, own, session, request, decide(overrides: Record<string, unknown> = {}) {
      const id = nextId++
      h.processes[0]!.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, method: "session/request_permission", params: { ...request, ...overrides } }) + "\n")
      return h.processes[0]!.messages.find(m => m.id === id)?.result
    } }
  } catch (error) { await h.dispose(); throw error }
}

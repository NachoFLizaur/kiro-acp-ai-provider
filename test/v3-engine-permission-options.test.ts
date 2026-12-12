import { expect, test } from "bun:test"
import { ACPClient } from "../src/acp-client"

test.each(["always-accept", "allow_always"])("v3 never selects persistent approval id %s even with a one-time kind", (optionId) => {
  const decisions: unknown[] = []
  const client = new ACPClient({ cwd: process.cwd(), engine: "v3", agent: "code",
    onPermission: () => ({ outcome: { outcome: "selected", optionId } }),
  })
  ;(client as any).sendResponse = (_id: number, decision: unknown) => decisions.push(decision)
  ;(client as any).sessionMcpEntries.set("session", [{ name: "bridge" }])
  const request = { sessionId: "session", toolCall: { toolCallId: "call" },
    options: [{ optionId, kind: "allow_once" }],
    _meta: { kiro: { mcpTool: { identity: { serverName: "bridge" } } } },
  }
  ;(client as any).handlePermissionRequest(1, request)
  ;(client as any).handlePermissionRequest(2, { ...request, _meta: undefined })
  expect(decisions).toEqual([{ outcome: { outcome: "cancelled" } }, { outcome: { outcome: "cancelled" } }])
})

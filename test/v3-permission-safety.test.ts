import { expect, test } from "bun:test"
import { KiroBridgeError, KiroSessionRestoreError, v3Engine } from "../src/kiro-engine"
import { v3Harness } from "./v3-fixtures"

for (const optionId of ["allow-always", "trust", "always_allow", "always-accept", "future"]) test(`v3 refuses unrecognized approval id ${optionId}`, () => {
  expect(v3Engine.permissionOptionAllowed({ optionId, kind: "allow_once" })).toBe(false)
})

test("v3 permits only compatible one-time wire ids", () => {
  for (const [optionId, kind] of [["accept", "allow_once"], ["reject", "reject_once"], ["allow_once", "allow_once"], ["reject_once", "reject_once"]]) {
    expect(v3Engine.permissionOptionAllowed({ optionId, kind })).toBe(true)
    expect(v3Engine.permissionOptionAllowed({ optionId, kind: "allow_always" })).toBe(false)
  }
  expect(v3Engine.permissionOptionAllowed({ optionId: "reject", kind: "allow_once" })).toBe(false)
})

for (const decision of ["throw", null, {}, { outcome: {} }]) test(`invalid permission handler replies are cancelled: ${JSON.stringify(decision)}`, async () => {
  const h = v3Harness({ onPermission: (() => { if (decision === "throw") throw new Error("handler failed"); return decision }) as any })
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    h.processes[0]!.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 100, method: "session/request_permission", params: {
      sessionId, toolCall: { toolCallId: "call" }, options: [{ optionId: "reject", kind: "reject_once" }],
    } }) + "\n")
    expect(h.processes[0]!.messages.find(m => m.id === 100)?.result).toEqual({ outcome: { outcome: "cancelled" } })
  } finally { await h.dispose() }
})

for (const failure of ["bridgeErrors", "restoreFailures"]) test(`permissions fail closed after ${failure}`, async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const session = await h.client.createSessionWithToolsPath(h.client.createSessionToolsFilePath("permission"))
    const sessionId = session.sessionId
    const entry = Reflect.get(h.client, "sessionMcpEntries").get(sessionId)[0]
    Reflect.get(h.client, "invalidateSession").call(h.client, sessionId, failure === "bridgeErrors" ? new KiroBridgeError(sessionId) : new KiroSessionRestoreError(sessionId))
    h.processes[0]!.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 100, method: "session/request_permission", params: {
      sessionId, toolCall: { toolCallId: "call" }, options: [{ optionId: "accept", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }],
      _meta: { kiro: { mcpTool: { identity: { serverName: entry.name } } } },
    } }) + "\n")
    expect(h.processes[0]!.messages.find(m => m.id === 100)?.result).toEqual({ outcome: { outcome: "selected", optionId: "reject" } })
  } finally { await h.dispose() }
})

test("a custom handler cannot authorize tools outside the session bridge", async () => {
  const h = v3Harness({ onPermission: () => ({ outcome: { outcome: "selected", optionId: "accept" } }) })
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    h.processes[0]!.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 100, method: "session/request_permission", params: {
      sessionId, toolCall: { toolCallId: "shell" }, options: [{ optionId: "accept", kind: "allow_once" }],
    } }) + "\n")
    expect(h.processes[0]!.messages.find(m => m.id === 100)?.result).toEqual({ outcome: { outcome: "cancelled" } })
  } finally { await h.dispose() }
})

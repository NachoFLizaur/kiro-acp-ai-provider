import { expect, test } from "bun:test"
import { ACPClient, type ACPSession, type PermissionRequest } from "../src/acp-client"
import { engineFor, v2Engine } from "../src/kiro-engine"

test("the legacy adapter preserves initialize validation and request payloads", () => {
  const options = { cwd: "/project", agent: "code", trustAllTools: true }
  const servers = [{ name: "bridge", command: "node", args: [], env: [] }]
  expect(engineFor(new ACPClient(options))).toBe(v2Engine)
  expect(v2Engine.scopedTools).toBe(false)
  for (const result of [null, {}, { agentCapabilities: {} }]) {
    expect(v2Engine.checkInitialize(result)).toBe("Invalid response from initialize: missing agentInfo")
  }
  for (const agentInfo of [null, {}, { name: "kiro-cli" }]) {
    expect(v2Engine.checkInitialize({ agentInfo })).toBeUndefined()
  }
  expect(v2Engine.newSessionParams(options, servers)).toEqual({ cwd: "/project", mcpServers: servers })
  expect(v2Engine.loadParams("saved", options, servers)).toEqual({ sessionId: "saved", cwd: "/project", mcpServers: servers })
  expect(() => v2Engine.checkSessionMode({} as ACPSession, options)).not.toThrow()
})

test("the legacy adapter reads only the legacy permission identity", () => {
  expect(v2Engine.permissionServerName({ _meta: { mcpToolIdentity: { serverName: "own" } } } as PermissionRequest)).toBe("own")
  expect(v2Engine.permissionServerName({ _meta: { kiro: { mcpTool: { identity: { serverName: "other" } } } } } as PermissionRequest)).toBeUndefined()
})

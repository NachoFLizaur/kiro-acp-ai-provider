import { afterEach, expect, mock, spyOn, test } from "bun:test"
import * as childProcess from "node:child_process"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ACPClient } from "../src/acp-client"
import { createKiroAcp } from "../src/kiro-acp-provider"
import { v2Engine, v3Engine } from "../src/kiro-engine"
import { generateToollessAgentConfig } from "../src/agent-config"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

for (const engine of [undefined, "v2"] as const) test(`v2 preserves argv and config with explicit engine ${String(engine)}`, () => {
  const client = new ACPClient({ cwd: tmpdir(), engine, agent: "code", trustAllTools: true })
  expect(client.getEngine()).toBe("v2")
  expect(v2Engine.launchArgs(client.getOptions(), "code-abcd")).toEqual(["acp", "--agent-engine", "v2", "--agent", "code-abcd", "--trust-all-tools"])
  expect(v2Engine.launchArgs({ cwd: tmpdir() })).toEqual(["acp", "--agent-engine", "v2"])
  expect(v2Engine.agentConfig({ name: "code-abcd", prompt: "prompt", model: "model" })).toEqual(
    generateToollessAgentConfig({ name: "code-abcd", prompt: "prompt", model: "model" }))
  expect(v2Engine.newSessionParams("project", [{ name: "bridge" }], "code-abcd")).toEqual({ cwd: "project", mcpServers: [{ name: "bridge" }] })
  expect(v2Engine.checkInitialize({ agentCapabilities: {} })).toContain("missing agentInfo")
})

test("v3 initializes without agentInfo, ignores v2 flags and retains logging", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "v3-init-"))
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true }))
  const proc = new EventEmitter() as any
  proc.stdin = new PassThrough()
  proc.stdout = new PassThrough()
  proc.stderr = new PassThrough()
  proc.stdin.on("data", (chunk: Buffer) => {
    const request = JSON.parse(chunk.toString())
    if (request.method === "initialize") proc.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: true, _meta: { kiro: { logging: { logDir: "logs/session" } } } } },
    }) + "\n")
  })
  proc.stdin.on("finish", () => proc.emit("exit", 0, null))
  const spawn = spyOn(childProcess, "spawn").mockReturnValue(proc)
  cleanups.push(() => spawn.mockRestore())
  const client = new ACPClient({ cwd, engine: "v3", agent: "code", trustAllTools: true })
  cleanups.push(() => client.stop())
  const init = await client.start()
  expect(init.agentInfo).toBeUndefined()
  expect(spawn.mock.calls[0]?.[1]).toEqual(["acp", "--agent-engine", "v3"])
  expect(Reflect.get(client, "logDirectory")).toBe("logs/session")
  expect(client.clone().getEngine()).toBe("v3")
})

test.each([null, {}, { agentCapabilities: null }, { agentCapabilities: [] }])("v3 rejects invalid capabilities (%j)", (result) => {
  expect(v3Engine.checkInitialize(result as any)).toContain("missing agentCapabilities")
})

test("v3 trustAllTools does not approve unbound bridge or built-in requests", () => {
  const client = new ACPClient({ cwd: tmpdir(), engine: "v3", trustAllTools: true })
  const send = spyOn(client as any, "sendResponse").mockImplementation(() => {})
  cleanups.push(() => send.mockRestore())
  for (const toolCall of [{ title: "shell" }, { title: "@bridge/echo" }]) {
    ;(client as any).handlePermissionRequest(1, { toolCall, options: [
      { optionId: "accept", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" },
    ] })
    expect(send.mock.calls.at(-1)?.[1]).toEqual({ outcome: { outcome: "selected", optionId: "reject" } })
  }
})

test("provider passes the engine through", async () => {
  const provider = createKiroAcp({ engine: "v3" })
  expect(provider.getClient().getEngine()).toBe("v3")
  await provider.shutdown()
})

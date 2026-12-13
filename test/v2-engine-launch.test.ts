import { afterEach, expect, spyOn, test } from "bun:test"
import * as childProcess from "node:child_process"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { ACPClient } from "../src/acp-client"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
function launch(rejection?: string, rpcError = false, exitCode = 2, options: { agent?: boolean; stderrAfterExit?: boolean; close?: boolean } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "v2-launch-"))
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true }))
  if (options.agent) {
    const bridge = join(cwd, "node_modules/kiro-acp-ai-provider/dist")
    mkdirSync(bridge, { recursive: true }); writeFileSync(join(bridge, "mcp-bridge.mjs"), "")
  }
  const requests: any[] = []
  const spawn = spyOn(childProcess, "spawn").mockImplementation((_command, argv) => {
    const proc = new EventEmitter() as any
    proc.stdin = new PassThrough()
    proc.stdout = new PassThrough()
    proc.stderr = new PassThrough()
    proc.stdin.on("finish", () => queueMicrotask(() => { proc.emit("exit", 0, null); proc.emit("close", 0, null) }))
    proc.stdin.on("data", (chunk: Buffer) => {
      const message = JSON.parse(chunk.toString())
      requests.push(message)
      if (message.method !== "initialize") return
      if (rejection && argv?.includes("--agent-engine")) {
        if (!options.stderrAfterExit) proc.stderr.write(rejection)
        queueMicrotask(() => {
          proc.emit("exit", exitCode, null); proc.stdout.end()
          setImmediate(() => {
            if (options.stderrAfterExit) proc.stderr.write(rejection)
            proc.stderr.end()
            if (options.close !== false) proc.emit("close", exitCode, null)
          })
        })
      } else if (rpcError) {
        proc.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "Unexpected initialize failure" } }) + "\n")
      } else {
        proc.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id,
          result: { agentInfo: { name: "kiro-cli", version: "3.10.2" }, agentCapabilities: {} },
        }) + "\n")
      }
    })
    return proc
  })
  cleanups.push(() => spawn.mockRestore())
  const client = new ACPClient({ cwd, ...(options.agent ? { agent: "code" } : {}), clientInfo: { name: "custom-host", version: "1" } })
  cleanups.push(() => client.stop())
  return { client, spawn, requests }
}

test("v2 is pinned independently of the initialize client name", async () => {
  const h = launch()
  await h.client.start()
  expect(h.spawn.mock.calls[0]?.[1]).toEqual(["acp", "--agent-engine", "v2"])
  expect(h.requests[0].params.clientInfo.name).toBe("custom-host")
})

test("older CLIs retry once without an explicitly rejected engine argument", async () => {
  const h = launch("error: unexpected argument '--agent-engine' found\n\nUsage: kiro-cli acp [OPTIONS]\n")
  await h.client.start()
  expect(h.spawn.mock.calls.map((call) => call[1])).toEqual([["acp", "--agent-engine", "v2"], ["acp"]])
  expect(h.requests.filter((request) => request.method === "initialize")).toHaveLength(2)
})

test("an engine-flag retry preserves the caller's tracked tools file until stop", async () => {
  const h = launch("error: unexpected argument '--agent-engine' found\n", false, 2, { agent: true })
  const path = h.client.createSessionToolsFilePath("retry-tools")
  const contents = JSON.stringify({ tools: [{ name: "echo", inputSchema: {} }] })
  writeFileSync(path, contents)
  h.client.startedToolless = true
  await h.client.start(path)
  expect(existsSync(path)).toBe(true)
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ ...JSON.parse(contents), ipcPort: h.client.getIPCServer()!.getPort(), ipcSecret: h.client.getIPCServer()!.getSecret() })
  expect(h.client.startedToolless).toBe(true)
  expect(h.spawn).toHaveBeenCalledTimes(2)
  await h.client.stop()
  expect(existsSync(path)).toBe(false)
})

test("engine-flag rejection stderr can arrive after exit but before close", async () => {
  const h = launch("error: unexpected argument '--agent-engine' found\n", false, 2, { stderrAfterExit: true })
  await h.client.start()
  expect(h.spawn.mock.calls.map(call => call[1])).toEqual([["acp", "--agent-engine", "v2"], ["acp"]])
})

test("engine-flag retry refuses incomplete stderr after a bounded close wait", async () => {
  const h = launch("error: unexpected argument '--agent-engine' found\n", false, 2, { close: false })
  await expect(h.client.start()).rejects.toThrow("code=2")
  expect(h.spawn).toHaveBeenCalledTimes(1)
})

test("v2 does not retry when a different argument is rejected", async () => {
  const h = launch("error: unexpected argument '--model' found\n")
  const result = await h.client.start().catch((error) => error)
  expect(result).toBeInstanceOf(Error)
  expect(h.spawn).toHaveBeenCalledTimes(1)
})

test("v2 does not retry initialize protocol errors", async () => {
  const h = launch(undefined, true)
  await expect(h.client.start()).rejects.toMatchObject({ code: -32603 })
  expect(h.spawn).toHaveBeenCalledTimes(1)
})

test("the engine-argument wording cannot authorize retry after a different exit", async () => {
  const h = launch("error: unexpected argument '--agent-engine' found\n", false, 3)
  await expect(h.client.start()).rejects.toThrow("code=3")
  expect(h.spawn).toHaveBeenCalledTimes(1)
})

import { afterEach, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createIPCServer } from "../src/ipc-server"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

test("persistent bridges read current definitions before dispatching each call", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "persistent-bridge-"))
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true }))
  const server = createIPCServer()
  await server.start()
  cleanups.push(() => server.stop())
  const calls: string[] = []
  const path = join(cwd, "tools.json")
  server.getLaneRouter().register("session", (call) => {
    calls.push(call.toolName)
    server.resolveToolResult({ callId: call.callId, result: call.toolName })
  }, path)
  function write(name: string) {
    writeFileSync(`${path}.next`, JSON.stringify({ tools: [{ name, description: name, inputSchema: { type: "object", properties: {} } }],
      cwd, ipcPort: server.getPort(), ipcSecret: server.getSecret(), refreshOnCall: true,
    }))
    renameSync(`${path}.next`, path)
  }
  write("old")
  const proc = spawn(process.execPath, [join(import.meta.dir, "../src/mcp-bridge.ts"), "--tools", path], { stdio: ["pipe", "pipe", "pipe"] })
  const lines = createInterface({ input: proc.stdout! })
  const pending = new Map<number, (message: any) => void>()
  const timers: Array<ReturnType<typeof setTimeout>> = []
  cleanups.push(() => { for (const timer of timers) clearTimeout(timer); lines.close(); proc.kill() })
  lines.on("line", (line) => {
    const message = JSON.parse(line)
    if (typeof message.id === "number") { pending.get(message.id)?.(message); pending.delete(message.id) }
  })
  let id = 0
  const request = (method: string, params: unknown): Promise<any> => new Promise((resolve, reject) => {
    const key = ++id
    const timer = setTimeout(() => reject(new Error("Bridge response timed out")), 3000)
    timers.push(timer)
    pending.set(key, (message) => { clearTimeout(timer); resolve(message) })
    proc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: key, method, params }) + "\n")
  })
  await request("initialize", {})
  expect((await request("tools/list", {})).result.tools[0].name).toBe("old")
  write("new")
  expect((await request("tools/call", { name: "old", arguments: {} })).error?.code).toBe(-32602)
  expect(calls).toEqual([])
  expect((await request("tools/call", { name: "new", arguments: {} })).result.content[0].text).toBe("new")
  expect(calls).toEqual(["new"])
})

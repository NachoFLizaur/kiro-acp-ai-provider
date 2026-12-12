import { afterEach, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createIPCServer } from "../src/ipc-server"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

test("the bridge and IPC preserve each call's tools-file generation", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "bridge-generation-"))
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true }))
  const server = createIPCServer()
  await server.start()
  cleanups.push(() => server.stop())
  const path = join(cwd, "tools.json")
  const seen: any[] = []
  const handler = (call: any) => { seen.push(call); server.resolveToolResult({ callId: call.callId, result: "done" }) }
  server.getLaneRouter().register("session", handler, path, "first")
  function write(generation: string) {
    writeFileSync(`${path}.next`, JSON.stringify({ tools: [{ name: "echo", description: "echo", inputSchema: { type: "object", properties: {} } }],
      cwd, ipcPort: server.getPort(), ipcSecret: server.getSecret(), refreshOnCall: true, laneGeneration: generation,
    }))
    renameSync(`${path}.next`, path)
  }
  write("first")
  const proc = spawn(process.execPath, [join(import.meta.dir, "../src/mcp-bridge.ts"), "--tools", path], { stdio: ["pipe", "pipe", "pipe"] })
  const lines = createInterface({ input: proc.stdout! })
  const pending = new Map<number, (message: any) => void>()
  const timers: Array<ReturnType<typeof setTimeout>> = []
  cleanups.push(() => { for (const timer of timers) clearTimeout(timer); lines.close(); proc.kill() })
  lines.on("line", (line) => { const message = JSON.parse(line); if (typeof message.id === "number") { pending.get(message.id)?.(message); pending.delete(message.id) } })
  let id = 0
  const request = (method: string, params: unknown): Promise<any> => new Promise((resolve, reject) => {
    const key = ++id
    const timer = setTimeout(() => reject(new Error("Bridge response timed out")), 3000)
    timers.push(timer)
    pending.set(key, (message) => { clearTimeout(timer); resolve(message) })
    proc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: key, method, params }) + "\n")
  })
  await request("initialize", {})
  await request("tools/call", { name: "echo", arguments: {} })
  expect(seen[0]?.laneGeneration).toBe("first")
  server.getLaneRouter().cancel(path, "first")
  server.getLaneRouter().register("session", handler, path, "second")
  write("second")
  await request("tools/call", { name: "echo", arguments: {} })
  expect(seen[1]?.laneGeneration).toBe("second")
})

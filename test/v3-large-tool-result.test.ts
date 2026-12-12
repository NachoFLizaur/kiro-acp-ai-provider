import { afterEach, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createIPCServer } from "../src/ipc-server"
const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn() })
test("v3 bridge pages an 80k result without losing structured images", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "large-result-")); cleanup.push(() => rmSync(cwd, { recursive: true, force: true }))
  const server = createIPCServer(); await server.start(); cleanup.push(() => server.stop())
  const path = join(cwd, "tools.json")
  const text = "X".repeat(80000)
  server.getLaneRouter().register("s", (call) => server.resolveToolResult({ callId: call.callId, result: text, content: [{ type: "text", text }, { type: "image", data: "pixel", mimeType: "image/png" }] }), path, "turn")
  writeFileSync(path, JSON.stringify({ tools: [{ name: "large", description: "large", inputSchema: { type: "object" } }], ipcPort: server.getPort(), ipcSecret: server.getSecret(), refreshOnCall: true, laneGeneration: "turn" }))
  const proc = spawn(process.execPath, [join(import.meta.dir, "../src/mcp-bridge.ts"), "--tools", path], { stdio: ["pipe", "pipe", "pipe"] })
  const lines = createInterface({ input: proc.stdout! }); const pending = new Map<number, (m: any) => void>(); const timers: any[] = []
  cleanup.push(() => { timers.forEach(clearTimeout); lines.close(); proc.kill() })
  lines.on("line", (line) => { const m = JSON.parse(line); if (typeof m.id === "number") { pending.get(m.id)?.(m); pending.delete(m.id) } })
  let serial = 0
  const request = (method: string, params: unknown): Promise<any> => new Promise((resolve, reject) => {
    const id = ++serial; const timer = setTimeout(() => reject(new Error("Bridge timed out")), 3000); timers.push(timer)
    pending.set(id, (m) => { clearTimeout(timer); resolve(m) }); proc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
  })
  await request("initialize", {})
  const first = (await request("tools/call", { name: "large", arguments: {} })).result
  expect(first.content[0].text.length).toBeLessThanOrEqual(25000)
  expect(first.content[1]).toEqual({ type: "image", data: "pixel", mimeType: "image/png" })
  const reader = (await request("tools/list", {})).result.tools.find((tool: any) => tool.name.startsWith("read_tool_result_"))
  const id = /id="([a-f0-9]+)"/.exec(first.content[0].text)![1]
  let combined = first.content[0].text.split("\n\n[Tool result page")[0]
  for (let page = 2; page <= 4; page++) {
    const next = (await request("tools/call", { name: reader.name, arguments: { id, page } })).result
    expect(next.content[0].text.length).toBeLessThanOrEqual(25000)
    combined += next.content[0].text.split("\n\n[Tool result page")[0]
  }
  expect(combined).toBe(text)
  expect((await request("tools/call", { name: reader.name, arguments: { id: "/etc/passwd", page: 1 } })).result.isError).toBe(true)
})

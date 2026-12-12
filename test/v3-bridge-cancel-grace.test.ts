import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { createInterface } from "node:readline"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

test("a slow cancellation acknowledgement is not an unmarked bridge disconnect", async () => {
  let requestStarted!: () => void, markerCompleted!: () => void, toolClosed!: () => void
  const started = new Promise<void>(resolve => { requestStarted = resolve })
  const marked = new Promise<void>(resolve => { markerCompleted = resolve })
  const closed = new Promise<void>(resolve => { toolClosed = resolve })
  let acknowledged = false, unmarked = false
  const timers: Array<ReturnType<typeof setTimeout>> = []
  const server = createServer((req, res) => {
    req.resume()
    if (req.url === "/health") res.end(JSON.stringify({ status: "ok" }))
    else if (req.url === "/tool/pending") {
      res.once("close", () => { unmarked = !acknowledged; toolClosed() })
      requestStarted()
    } else if (req.url === "/tool/cancel") {
      timers.push(setTimeout(() => { acknowledged = true; res.end(JSON.stringify({ status: "ok" })); markerCompleted() }, 1300))
    } else res.end()
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  const cwd = mkdtempSync(join(tmpdir(), "bridge-cancel-grace-"))
  const path = join(cwd, "tools.json")
  writeFileSync(path, JSON.stringify({ tools: [{ name: "echo", inputSchema: { type: "object" } }],
    ipcPort: (server.address() as { port: number }).port, ipcSecret: "secret", refreshOnCall: true, laneGeneration: "turn" }))
  const proc = spawn(process.execPath, [join(import.meta.dir, "../src/mcp-bridge.ts"), "--tools", path], { stdio: ["pipe", "pipe", "ignore"] })
  const lines = createInterface({ input: proc.stdout! })
  const messages: any[] = []
  lines.on("line", line => messages.push(JSON.parse(line)))
  const send = (message: unknown) => proc.stdin!.write(JSON.stringify(message) + "\n")
  try {
    send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: {} } })
    await started
    send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } })
    await marked
    await closed
    expect(unmarked).toBe(false)
    expect(messages.some(m => m.id === 1)).toBe(false)
  } finally {
    for (const timer of timers) clearTimeout(timer)
    lines.close(); proc.kill()
    await new Promise<void>(resolve => proc.once("exit", () => resolve()))
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(cwd, { recursive: true, force: true })
  }
})

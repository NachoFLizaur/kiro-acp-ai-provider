import { expect, test } from "bun:test"
import { createServer } from "node:http"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { deadline, mcpProcess } from "./v3-call-fixture"

test("a slow MCP cancellation acknowledgement precedes intentional HTTP disconnect", async () => {
  let started!: () => void, marked!: () => void, closed!: () => void
  const start = new Promise<void>(resolve => { started = resolve }), marker = new Promise<void>(resolve => { marked = resolve }), close = new Promise<void>(resolve => { closed = resolve })
  let acknowledged = false, unmarked = false
  const timers: Array<ReturnType<typeof setTimeout>> = []
  const server = createServer((req, res) => {
    req.resume()
    if (req.url === "/health") res.end(JSON.stringify({ status: "ok" }))
    else if (req.url === "/tool/pending") {
      res.once("close", () => { unmarked = !acknowledged; closed() })
      started()
    } else if (req.url === "/tool/cancel") timers.push(setTimeout(() => { acknowledged = true; res.end(JSON.stringify({ status: "ok" })); marked() }, 1300))
    else res.end()
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  const cwd = mkdtempSync(join(tmpdir(), "cancel-grace-")), path = join(cwd, "tools.json")
  writeFileSync(path, JSON.stringify({ tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object", properties: {} } }],
    ipcPort: (server.address() as { port: number }).port, ipcSecret: "secret", refreshOnCall: true, laneGeneration: "turn",
  }))
  const bridge = mcpProcess(path)
  try {
    await bridge.request("initialize").response
    bridge.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo", arguments: {} } })
    await deadline(start)
    bridge.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } })
    await deadline(marker, 3000)
    await deadline(close)
    expect(unmarked).toBe(false)
    expect(bridge.messages.some(message => message.id === 2)).toBe(false)
  } finally {
    for (const timer of timers) clearTimeout(timer)
    await bridge.dispose()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(cwd, { recursive: true, force: true })
  }
})

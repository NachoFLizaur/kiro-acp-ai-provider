import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createIPCServer } from "../src/ipc-server"

test("paging preserves the bridge's suppressed cancellation reply and retired call", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "paged-cancel-"))
  const server = createIPCServer()
  await server.start()
  const path = join(cwd, "tools.json")
  let cancelledId = ""
  server.getLaneRouter().register("s", call => {
    if (!cancelledId) cancelledId = call.callId
    else server.resolveToolResult({ callId: call.callId, result: "next result" })
  }, path, "turn")
  writeFileSync(path, JSON.stringify({ tools: [{ name: "echo", inputSchema: { type: "object" } }],
    ipcPort: server.getPort(), ipcSecret: server.getSecret(), refreshOnCall: true, laneGeneration: "turn" }))
  const proc = spawn(process.execPath, [join(import.meta.dir, "../src/mcp-bridge.ts"), "--tools", path], { stdio: ["pipe", "pipe", "pipe"] })
  const lines = createInterface({ input: proc.stdout! })
  const replies = new Map<number, any>()
  lines.on("line", line => { const message = JSON.parse(line); if (typeof message.id === "number") replies.set(message.id, message) })
  const send = (message: unknown) => proc.stdin!.write(JSON.stringify(message) + "\n")
  const wait = async (ready: () => boolean) => { for (let i = 0; i < 500 && !ready(); i++) await Bun.sleep(2); expect(ready()).toBe(true) }
  try {
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
    await wait(() => replies.has(1))
    send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo", arguments: {} } })
    await wait(() => server.getPendingCount() === 1)
    send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } })
    await wait(() => server.hasRetiredCall(cancelledId))
    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", arguments: {} } })
    await wait(() => replies.has(3))
    expect(replies.get(3).result.content[0].text).toBe("next result")
    expect(replies.has(2)).toBe(false)
  } finally {
    lines.close(); proc.kill()
    await server.stop()
    rmSync(cwd, { recursive: true, force: true })
  }
})

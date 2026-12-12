import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createIPCServer } from "../src/ipc-server"

test("the bridge sends its fixed tools-file key with IPC calls", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-lane-"))
  const path = join(dir, "tools.json")
  const ipc = createIPCServer()
  const port = await ipc.start()
  writeFileSync(path, JSON.stringify({
    tools: [{ name: "read", description: "Read", inputSchema: { type: "object", properties: {} } }],
    ipcPort: port, ipcSecret: ipc.getSecret(),
  }))
  let laneId: string | undefined
  ipc.getLaneRouter().register("session", (call) => {
    laneId = call.laneId
    ipc.resolveToolResult({ callId: call.callId, result: "ok" })
  }, path)
  const child = spawn("perl", ["-e", "alarm shift; exec @ARGV", "10", process.execPath,
    join(import.meta.dir, "../src/mcp-bridge.ts"), "--tools", path], { stdio: ["pipe", "pipe", "pipe"] })
  const lines = createInterface({ input: child.stdout })
  try {
    const response = new Promise<any>((resolve, reject) => {
      child.once("error", reject)
      child.once("exit", (code) => reject(new Error(`Bridge exited before replying: ${code}`)))
      lines.on("line", (line) => {
        const message = JSON.parse(line)
        if (message.id === 1) resolve(message)
      })
    })
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read", arguments: {} } }) + "\n")
    expect(await response).toMatchObject({ result: { content: [{ type: "text", text: "ok" }] } })
    expect(laneId).toBe(path)
  } finally {
    lines.close()
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
    child.kill("SIGTERM")
    await exited
    await ipc.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

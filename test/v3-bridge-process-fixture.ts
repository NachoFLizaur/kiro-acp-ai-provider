import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createIPCServer } from "../src/ipc-server"
import type { MCPToolDefinition } from "../src/mcp-bridge-tools"

export async function bridgeProcessFixture(tools: MCPToolDefinition[], generation = "first", persistent = true, preload?: string, limitMs = 3000) {
  const cwd = mkdtempSync(join(tmpdir(), "v3-bridge-")), path = join(cwd, "tools.json")
  const server = createIPCServer()
  await server.start()
  const write = (next: MCPToolDefinition[], laneGeneration: string) => {
    writeFileSync(`${path}.next`, JSON.stringify({ tools: next, cwd, ipcPort: server.getPort(), ipcSecret: server.getSecret(),
      ...(persistent ? { refreshOnCall: true, laneGeneration } : {}),
    }))
    renameSync(`${path}.next`, path)
  }
  write(tools, generation)
  if (preload) writeFileSync(join(cwd, "preload.cjs"), preload)
  const proc = spawn(process.execPath, [...(preload ? ["--preload", join(cwd, "preload.cjs")] : []), join(import.meta.dir, "../src/mcp-bridge.ts"), "--tools", path], { stdio: ["pipe", "pipe", "pipe"] })
  const lines = createInterface({ input: proc.stdout! })
  const messages: any[] = [], listeners = new Set<() => void>()
  const pending = new Map<number, { resolve(message: any): void; timer: ReturnType<typeof setTimeout> }>()
  let id = 0, stderr = ""
  proc.stderr!.on("data", chunk => { stderr += chunk.toString(); for (const listener of listeners) listener() })
  lines.on("line", line => {
    const message = JSON.parse(line); messages.push(message)
    const waiting = pending.get(message.id)
    if (waiting) { clearTimeout(waiting.timer); pending.delete(message.id); waiting.resolve(message) }
    for (const listener of listeners) listener()
  })
  return { cwd, path, server, messages, write, proc, stderr: () => stderr,
    request(method: string, params: unknown = {}): Promise<any> {
      return new Promise((resolve, reject) => {
        const key = ++id, timer = setTimeout(() => { pending.delete(key); reject(new Error("Bridge response timed out")) }, limitMs)
        pending.set(key, { resolve, timer })
        proc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: key, method, params }) + "\n")
      })
    },
    until(predicate: () => boolean): Promise<void> {
      if (predicate()) return Promise.resolve()
      return new Promise((resolve, reject) => {
        const listener = () => { if (predicate()) { clearTimeout(timer); listeners.delete(listener); resolve() } }
        const timer = setTimeout(() => { listeners.delete(listener); reject(new Error("Bridge notification timed out")) }, limitMs)
        listeners.add(listener)
      })
    },
    async dispose() {
      for (const item of pending.values()) clearTimeout(item.timer)
      lines.close()
      if (proc.exitCode === null) await new Promise<void>(resolve => {
        const timer = setTimeout(() => { proc.kill("SIGKILL"); resolve() }, 3000)
        proc.once("exit", () => { clearTimeout(timer); resolve() })
        proc.kill("SIGTERM")
      })
      await server.stop()
      rmSync(cwd, { recursive: true, force: true })
    },
  }
}

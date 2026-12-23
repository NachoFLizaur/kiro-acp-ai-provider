import { spyOn } from "bun:test"
import * as cp from "node:child_process"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { ACPClient, type ACPClientOptions } from "../src/acp-client"
import { isolateSessionStorage } from "./session-test-storage"

export function failureFixture(options: Partial<ACPClientOptions> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "client-recovery-"))
  const restoreStorage = isolateSessionStorage(cwd)
  const client = new ACPClient({ cwd, agent: "code", ...options })
  const bridge = spyOn(ACPClient.prototype as any, "resolveBridgePath").mockReturnValue(join(cwd, "mcp-bridge.mjs"))
  const processes: any[] = []
  let handler: (m: any, p: any) => unknown = () => false
  let sessions = 0
  const spawn = spyOn(cp, "spawn").mockImplementation((_file, argv, options) => {
    const agent = argv?.includes("--agent") ? argv[argv.indexOf("--agent") + 1] : "kiro_default"
    const p = new EventEmitter() as any
    p.mode = { id: agent, name: "Agent", description: options?.env?.KIRO_AGENT_CONFIG_DIR ? JSON.parse(readFileSync(join(options.env.KIRO_AGENT_CONFIG_DIR, `${agent}.json`), "utf8")).description : undefined }
    p.stdin = new PassThrough(); p.stdout = new PassThrough(); p.stderr = new PassThrough(); p.messages = []
    p.kill = () => { queueMicrotask(() => { p.emit("exit", null, "SIGTERM"); p.emit("close", null, "SIGTERM") }); return true }
    p.reply = (id: number, result: unknown) => p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n")
    p.notify = (method: string, params: unknown) => p.stdout.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n")
    p.stdin.on("finish", () => queueMicrotask(() => { p.emit("exit", 0, null); p.emit("close", 0, null) }))
    p.stdin.on("data", (chunk: Buffer) => {
      const m = JSON.parse(chunk.toString()); p.messages.push(m)
      if (handler(m, p)) return
      if (m.method === "initialize") p.reply(m.id, { agentInfo: { name: "kiro-cli", version: "3.10.2" }, agentCapabilities: {} })
      if (m.method === "session/new") p.reply(m.id, { sessionId: `session-${++sessions}`, modes: { currentModeId: agent, availableModes: [p.mode] }, models: { currentModelId: "model", availableModels: [] } })
      if (m.method === "session/prompt") p.reply(m.id, { stopReason: "end_turn" })
    })
    processes.push(p); return p
  })
  return { cwd, client, processes, spawn, handle(fn: typeof handler) { handler = fn }, async dispose() { await client.stop(); spawn.mockRestore(); bridge.mockRestore(); restoreStorage(); rmSync(cwd, { recursive: true, force: true }) } }
}

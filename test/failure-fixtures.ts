import { spyOn } from "bun:test"
import * as cp from "node:child_process"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { ACPClient, type ACPClientOptions } from "../src/acp-client"
import { isolateSessionStorage } from "./session-test-storage"

export function failureFixture(options: Partial<ACPClientOptions> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "client-recovery-"))
  const restoreStorage = isolateSessionStorage(cwd)
  const bridge = join(cwd, "node_modules/kiro-acp-ai-provider/dist")
  mkdirSync(bridge, { recursive: true }); writeFileSync(join(bridge, "mcp-bridge.mjs"), "")
  const client = new ACPClient({ cwd, agent: "code", ...options })
  const processes: any[] = []
  let handler: (m: any, p: any) => unknown = () => false
  let sessions = 0
  const spawn = spyOn(cp, "spawn").mockImplementation((_file, argv) => {
    const p = new EventEmitter() as any
    p.stdin = new PassThrough(); p.stdout = new PassThrough(); p.stderr = new PassThrough(); p.messages = []
    p.reply = (id: number, result: unknown) => p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n")
    p.notify = (method: string, params: unknown) => p.stdout.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n")
    p.stdin.on("finish", () => queueMicrotask(() => p.emit("exit", 0, null)))
    p.stdin.on("data", (chunk: Buffer) => {
      const m = JSON.parse(chunk.toString()); p.messages.push(m)
      if (handler(m, p)) return
      if (m.method === "initialize") p.reply(m.id, { agentInfo: { name: "kiro-cli", version: "3.10.2" }, agentCapabilities: options.engine === "v3" ? { sessionCapabilities: { close: {} } } : {} })
      if (m.method === "session/new") p.reply(m.id, { sessionId: `session-${++sessions}`,
        modes: { currentModeId: options.engine === "v3" ? m.params._meta.kiro.modeId : argv![argv!.indexOf("--agent") + 1], availableModes: [] },
        models: { currentModelId: "model", availableModels: [] },
        ...(options.engine === "v3" ? { configOptions: [{ id: "model", currentValue: "model", options: [] }] } : {}) })
      if (m.method === "session/prompt") p.reply(m.id, { stopReason: "end_turn" })
      if (options.engine === "v3" && m.method === "session/close") p.reply(m.id, {})
      if (options.engine === "v3" && m.method === "session/load") p.reply(m.id, { sessionId: m.params.sessionId,
        modes: { currentModeId: client.getAgentName(), availableModes: [] }, models: { currentModelId: "model", availableModels: [] },
        configOptions: [{ id: "model", currentValue: "model", options: [] }] })
    })
    processes.push(p); return p
  })
  return { cwd, client, processes, handle(fn: typeof handler) { handler = fn }, async dispose() { await client.stop(); spawn.mockRestore(); restoreStorage(); rmSync(cwd, { recursive: true, force: true }) } }
}

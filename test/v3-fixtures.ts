import { spyOn } from "bun:test"
import * as childProcess from "node:child_process"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { ACPClient, type ACPClientOptions } from "../src/acp-client"

export function v3ConfigOptions(model = "claude-haiku-5.5", effort = "medium") {
  return [
    { type: "select", id: "model", name: "Model", category: "model", currentValue: model, options: [
      { value: "claude-haiku-5.5", name: "claude-haiku-5.5", description: "Claude Haiku 5.5 model with 1M context window",
        _meta: { kiro: { rateMultiplier: 0.06, hasEffort: true, effortLevels: ["low", "medium", "high", "xhigh", "max"], defaultEffortLevel: "medium" } } },
      { value: "claude-haiku-4.5", name: "claude-haiku-4.5", _meta: { kiro: { hasEffort: false } } },
    ] },
    ...(model === "claude-haiku-4.5" ? [] : [{ type: "select", id: "effortLevel", name: "Effort", category: "thought_level", currentValue: effort,
      options: ["low", "medium", "high", "xhigh", "max"].map((value) => ({ value, name: value })),
    }]),
  ]
}

export class FakeACPProcess extends EventEmitter {
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  messages: any[] = []
  constructor(readonly handler: (message: any, proc: FakeACPProcess) => void) {
    super()
    this.stdin.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString().trim().split("\n")) {
        const message = JSON.parse(line)
        this.messages.push(message)
        handler(message, this)
      }
    })
    this.stdin.on("finish", () => this.emit("exit", 0, null))
  }
  reply(id: number, result: unknown) { this.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n") }
  notify(method: string, params: unknown) { this.stdout.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n") }
  kill() { this.emit("exit", null, "SIGTERM"); return true }
}

export function v3Harness(options: Partial<ACPClientOptions> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "v3-client-"))
  const bridgeDir = join(cwd, "node_modules", "kiro-acp-ai-provider", "dist")
  mkdirSync(bridgeDir, { recursive: true })
  writeFileSync(join(bridgeDir, "mcp-bridge.mjs"), "")
  const client = new ACPClient({ cwd, engine: "v3", agent: "code", ...options })
  const processes: FakeACPProcess[] = []
  let handler: (message: any, proc: FakeACPProcess) => boolean | void = () => false
  const spawn = spyOn(childProcess, "spawn").mockImplementation(() => {
    const proc = new FakeACPProcess((message, proc) => {
      if (handler(message, proc)) return
      switch (message.method) {
        case "initialize": proc.reply(message.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } }); break
        case "session/new": proc.reply(message.id, {
          sessionId: `session-${processes.length}-${proc.messages.filter((m) => m.method === "session/new").length}`,
          modes: { currentModeId: message.params._meta?.kiro?.modeId ?? "vibe", availableModes: [] },
          configOptions: v3ConfigOptions(),
        }); break
        case "session/prompt": proc.reply(message.id, { stopReason: "end_turn" }); break
        case "_kiro.dev/commands/execute": proc.reply(message.id, { success: true, message: "selected" }); break
      }
    })
    processes.push(proc)
    return proc as any
  })
  return {
    cwd, client, processes, spawn,
    handle(fn: typeof handler) { handler = fn },
    async dispose() {
      await client.stop()
      spawn.mockRestore()
      rmSync(cwd, { recursive: true, force: true })
    },
  }
}

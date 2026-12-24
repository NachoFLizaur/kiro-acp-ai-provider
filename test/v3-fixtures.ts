import { spyOn } from "bun:test"
import * as childProcess from "node:child_process"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { ACPClient, type ACPClientOptions } from "../src/acp-client"
import { isolateSessionStorage } from "./session-test-storage"
import { resetEngineCompatibility } from "../src/engine-selection"

export const v3Initialize = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    sessionCapabilities: { close: {} },
    _meta: { kiro: { strictSessionLoad: true } },
  },
}

/** Let every fake Kiro v3 take documents, as the real one does, until the returned function is called. */
export function acceptDocuments(): () => void {
  const capabilities: Record<string, unknown> = v3Initialize.agentCapabilities
  capabilities.promptCapabilities = { image: true, embeddedContext: true }
  return () => { delete capabilities.promptCapabilities }
}

export function v3ConfigOptions(model = "model", effort = "medium") {
  return [{ id: "model", currentValue: model, options: [
    { value: "model", name: "Model", description: "A tool-capable model", _meta: { kiro: { hasEffort: true, effortLevels: ["low", "medium", "high"], defaultEffortLevel: "medium" } } },
    { value: "other", name: "Other", _meta: { kiro: { hasEffort: false } } },
  ] }, ...(model === "other" ? [] : [{ id: "effortLevel", currentValue: effort, options: ["low", "medium", "high"].map(value => ({ value })) }])]
}

export class FakeACPProcess extends EventEmitter {
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  messages: any[] = []
  mode?: { id: string; name: string; description?: string }
  /** The MCP servers of each session this process holds; Kiro ignores new ones until the session is closed. */
  loaded = new Map<string, any[]>()
  constructor(handler: (message: any, proc: FakeACPProcess) => void, readonly argv: readonly string[] = []) {
    super()
    this.stdin.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString().trim().split("\n")) {
        const message = JSON.parse(line)
        this.messages.push(message)
        handler(message, this)
      }
    })
    this.stdin.on("finish", () => this.exit(0))
  }
  reply(id: number, result: any) {
    if (this.mode && Array.isArray(result?.modes?.availableModes)) for (const mode of result.modes.availableModes) {
      if (mode?.id === this.mode.id && mode.description === undefined) mode.description = this.mode.description
    }
    this.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n")
  }
  error(id: number, code: number, message: string, data?: unknown) { this.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message, data } }) + "\n") }
  notify(method: string, params: unknown) { this.stdout.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n") }
  exit(code: number) { this.stdout.end(); this.emit("exit", code, null); this.emit("close", code, null) }
  kill() { this.exit(0); return true }
}

export function v3Harness(options: Partial<ACPClientOptions> = {}, resetCompatibility = true) {
  if (resetCompatibility) resetEngineCompatibility()
  const cwd = mkdtempSync(join(tmpdir(), "v3-client-"))
  const storage = isolateSessionStorage(cwd)
  const bridge = spyOn(ACPClient.prototype as any, "resolveBridgePath").mockReturnValue(join(cwd, "mcp-bridge.mjs"))
  const client = new ACPClient({ cwd, engine: "v3", agent: "code", ...options })
  const processes: FakeACPProcess[] = []
  let handler: (message: any, proc: FakeACPProcess) => boolean | void = () => false
  let sessions = 0
  const spawn = spyOn(childProcess, "spawn").mockImplementation((_file, args, options) => {
    const argv = args as string[]
    const legacy = !argv.includes("v3")
    const proc = new FakeACPProcess((message, proc) => {
      if (handler(message, proc)) return
      switch (message.method) {
        case "initialize": proc.reply(message.id, legacy ? { agentInfo: { name: "kiro-cli", version: "3.10.2" }, agentCapabilities: {} } : v3Initialize); break
        case "session/new":
        case "session/load": {
          const sessionId = message.params.sessionId ?? `session-${++sessions}`
          const mode = message.params._meta?.kiro?.modeId ?? (legacy ? (argv.includes("--agent") ? argv[argv.indexOf("--agent") + 1] : "kiro_default") : "vibe")
          const servers = (!legacy && proc.loaded.get(sessionId)) || (message.params.mcpServers ?? [])
          proc.loaded.set(sessionId, servers)
          proc.notify("_kiro/tools/didChange", { sessionId, tags: servers.map((s: any) => ({ tag: `@${s.name}/echo`, source: "mcp" })) })
          proc.reply(message.id, { sessionId,
            modes: { currentModeId: mode, availableModes: legacy ? [{ id: mode, name: "Agent" }] : [] },
            models: { currentModelId: "model", availableModels: [] },
            configOptions: [{ id: "mode", currentValue: mode, options: [] }, ...v3ConfigOptions()],
          }); break
        }
        case "session/close": proc.loaded.delete(message.params.sessionId); proc.reply(message.id, {}); break
        case "session/prompt": proc.reply(message.id, { stopReason: "end_turn" }); break
        case "_kiro.dev/commands/execute": proc.reply(message.id, { success: true, message: "selected" }); break
      }
    }, argv)
    if (legacy && options?.env?.KIRO_AGENT_CONFIG_DIR) {
      const id = argv[argv.indexOf("--agent") + 1]!
      proc.mode = { id, name: "Agent", description: JSON.parse(readFileSync(join(options.env.KIRO_AGENT_CONFIG_DIR, `${id}.json`), "utf8")).description }
    }
    processes.push(proc)
    return proc as any
  })
  return {
    cwd, client, processes, spawn,
    handle(fn: typeof handler) { handler = fn },
    async dispose() {
      await client.stop()
      spawn.mockRestore()
      bridge.mockRestore()
      storage()
      rmSync(cwd, { recursive: true, force: true })
    },
  }
}

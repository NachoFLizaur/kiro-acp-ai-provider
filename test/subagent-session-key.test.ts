import { afterEach, expect, spyOn, test } from "bun:test"
import * as childProcess from "node:child_process"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { ACPClient } from "../src/acp-client"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { loadPersistedSession } from "../src/session-storage"
import { isolateSessionStorage } from "./session-test-storage"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
async function collect(stream: ReadableStream<LanguageModelV3StreamPart>) { for await (const _part of stream) {} }

for (const knownChild of [true, false]) test(`v2 parent wake retains its session with child key ${knownChild}`, async () => {
  const cwd = mkdtempSync(join(tmpdir(), "child-session-"))
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true }))
  cleanups.push(isolateSessionStorage(cwd))
  const bridge = spyOn(ACPClient.prototype as any, "resolveBridgePath").mockReturnValue(join(cwd, "mcp-bridge.mjs"))
  cleanups.push(() => bridge.mockRestore())
  const sessions = new Map<string, { owner: unknown; mode: string }>()
  const prompts: string[] = []
  const spawn = spyOn(childProcess, "spawn").mockImplementation((_command, argv, options) => {
    const name = argv![argv!.indexOf("--agent") + 1]!
    const description = JSON.parse(readFileSync(join(options!.env!.KIRO_AGENT_CONFIG_DIR!, `${name}.json`), "utf8")).description
    const proc = new EventEmitter() as any
    proc.stdin = new PassThrough(); proc.stdout = new PassThrough(); proc.stderr = new PassThrough()
    proc.stdin.on("finish", () => queueMicrotask(() => { proc.emit("exit", 0, null); proc.emit("close", 0, null) }))
    const reply = (id: number, result: unknown) => proc.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n")
    const sessionReply = (sessionId: string) => ({ sessionId, modes: { currentModeId: sessions.get(sessionId)!.mode, availableModes: [{ id: sessions.get(sessionId)!.mode, name: "Agent", description }] },
      models: { currentModelId: "model", availableModels: [] },
    })
    proc.stdin.on("data", (chunk: Buffer) => {
      const m = JSON.parse(chunk.toString())
      if (m.method === "initialize") reply(m.id, { agentInfo: { name: "kiro-cli", version: "3.10.2" }, agentCapabilities: {} })
      if (m.method === "session/new") {
        const id = `session-${sessions.size + 1}`
        sessions.set(id, { owner: proc, mode: argv![argv!.indexOf("--agent") + 1]! })
        reply(m.id, sessionReply(id))
      }
      if (m.method === "session/load") {
        const saved = sessions.get(m.params.sessionId)
        if (!saved || saved.owner !== proc) proc.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: `Session '${m.params.sessionId}' not found` } }) + "\n")
        else reply(m.id, sessionReply(m.params.sessionId))
      }
      if (m.method === "session/prompt") { prompts.push(m.params.sessionId); reply(m.id, { stopReason: "end_turn" }) }
    })
    return proc
  })
  const ready = spyOn(ACPClient.prototype, "waitForSessionTools").mockResolvedValue(true)
  cleanups.push(() => { spawn.mockRestore(); ready.mockRestore() })
  const client = new ACPClient({ cwd, agent: "code" })
  cleanups.push(() => client.stop())
  const model = new KiroACPLanguageModel("model", { client, affinityPrompts: new Map(), stall: { afterMs: 0 } })
  cleanups.push(() => model.shutdownSubClients())
  const tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const, properties: {} } }]
  const parent: LanguageModelV3Prompt = [{ role: "user", content: [{ type: "text", text: "Parent task" }] }]
  const parentHeaders = { "x-session-affinity": "parent-key", "x-opencode-session-id": "parent-host" }
  await collect((await model.doStream({ prompt: parent, tools, headers: parentHeaders })).stream)
  await collect((await model.doStream({ tools, prompt: [{ role: "user", content: [{ type: "text", text: "Child task" }] }],
    headers: { ...parentHeaders, "x-parent-session-id": "parent-host", "x-opencode-session-id": knownChild ? "child-host" : undefined },
  })).stream)
  expect(loadPersistedSession(cwd, "parent-key")?.kiroSessionId).toBe(prompts[0])
  expect(loadPersistedSession(cwd, "child-host")?.kiroSessionId).toBe(knownChild ? prompts[1] : undefined)
  await model.injectContext("Keep working on the parent task")
  expect(prompts[2]).toBe(prompts[0])
  parent.push({ role: "assistant", content: [{ type: "text", text: "Started the child" }] }, { role: "user", content: [{ type: "text", text: "Child finished" }] })
  await collect((await model.doStream({ prompt: parent, tools, headers: parentHeaders })).stream)
  expect(prompts[3]).toBe(prompts[0])
  expect(sessions.size).toBe(2)
})

test("a child without any affinity header is isolated instead of using the parent client", async () => {
  const client = new ACPClient({ cwd: process.cwd(), agent: "code" })
  const model = new KiroACPLanguageModel("model", { client })
  const isolated = spyOn(model as any, "doStreamIsolated").mockResolvedValue({ stream: new ReadableStream({ start(controller) { controller.close() } }) })
  const parent = spyOn(model as any, "startFreshPrompt").mockRejectedValue(new Error("parent route"))
  try {
    await model.doStream({ headers: { "x-parent-session-id": "parent" }, tools: [{ type: "function", name: "echo", inputSchema: {} }],
      prompt: [{ role: "user", content: [{ type: "text", text: "Child task" }] }] })
    expect(isolated).toHaveBeenCalledTimes(1)
    expect(isolated.mock.calls[0]![1]).toBe("child:parent")
    expect(parent).not.toHaveBeenCalled()
  } finally { isolated.mockRestore(); parent.mockRestore() }
})

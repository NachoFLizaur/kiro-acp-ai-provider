import { afterEach, expect, spyOn, test } from "bun:test"
import { ACPClient } from "../src/acp-client"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { engineDefaults, engineFor } from "../src/kiro-engine"
import { resetEngineCompatibility } from "../src/engine-selection"
import { loadPersistedSession, persistSession } from "../src/session-storage"
import { readFileSync } from "node:fs"
import { v3Harness } from "./v3-fixtures"

afterEach(() => { engineDefaults.value = "v2"; resetEngineCompatibility() })

const history: any[] = [...Array.from({ length: 200 }, (_, i) => [
  { role: "user", content: [{ type: "text", text: `old-${i} ${"x".repeat(300)}` }] },
  { role: "assistant", content: [{ type: "text", text: "y".repeat(300) }] },
]).flat(),
{ role: "assistant", content: [{ type: "tool-call", toolCallId: "old-call", toolName: "echo", input: { marker: "kept" } }] },
{ role: "tool", content: [{ type: "tool-result", toolCallId: "old-call", toolName: "echo", output: { type: "text", value: "foreign-result" } }] },
{ role: "user", content: [{ type: "text", text: "continue after engine change" }] }]
const options = { prompt: history, headers: { "x-session-affinity": "conversation" } }

for (const direction of ["v3 to fallback v2", "v2 to forced v3", "legacy to v3", "legacy to v2"]) test(`saved mapping boundary through model: ${direction}`, async () => {
  const producerEngine = direction.startsWith("v3") ? "v3" : "v2"
  const target = direction.endsWith("v2") ? "v2" : "v3"
  const h = v3Harness({ engine: producerEngine, agent: "code" }), warning = spyOn(console, "warn").mockImplementation(() => {})
  let consumer: ACPClient | undefined
  try {
    let previous: string
    if (direction.startsWith("legacy")) {
      previous = "legacy-saved"
      persistSession(h.cwd, previous, "conversation", "code")
      expect(loadPersistedSession(h.cwd, "conversation")?.engine).toBeUndefined()
    } else {
      const producer = new KiroACPLanguageModel("model", { client: h.client, contextWindow: 10000, stall: { afterMs: 0 } })
      for await (const part of (await producer.doStream(options)).stream) expect(part.type).not.toBe("error")
      const saved = loadPersistedSession(h.cwd, "conversation")!
      previous = saved.kiroSessionId
      expect(saved.engine).toBe(producerEngine)
      expect(saved.agentName).toBeDefined()
      await h.client.stop()
    }
    const start = h.processes.length
    if (direction === "v3 to fallback v2") {
      engineDefaults.value = "v3"
      h.handle((m, p) => {
        if (m.method === "initialize" && p.argv.includes("v3")) { p.reply(m.id, { protocolVersion: 1, agentCapabilities: {} }); return true }
      })
      consumer = new ACPClient({ cwd: h.cwd, agent: "code" })
    } else consumer = new ACPClient({ cwd: h.cwd, agent: "code", engine: target })
    const model = new KiroACPLanguageModel("model", { client: consumer, contextWindow: 10000, stall: { afterMs: 0 } })
    const result = await model.doStream(options), parts: any[] = []
    for await (const part of result.stream) parts.push(part)
    expect(parts.some(part => part.type === "error" || part.type === "tool-call")).toBe(false)
    expect(engineFor(consumer).id).toBe(target)
    const requests = h.processes.slice(start).flatMap(p => p.messages), compatible = direction === "legacy to v2"
    expect(requests.filter(m => m.method === "session/load")).toHaveLength(compatible ? 1 : 0)
    const saved = loadPersistedSession(h.cwd, "conversation")!
    expect(saved.engine).toBe(target)
    expect(saved.agentName).toBeDefined()
    if (!compatible) {
      expect(saved.kiroSessionId).not.toBe(previous)
      expect(result.request?.body).toContain("Earlier tool call: echo")
      expect(result.request?.body).toContain('"marker":"kept"')
      expect(result.request?.body).toContain("foreign-result")
      expect(result.request?.body).toContain("[Earlier conversation truncated.]")
      expect(result.request?.body?.length).toBeLessThanOrEqual(40000)
    }
    expect(requests.some(m => m.method === "session/set_mode")).toBe(false)
    expect(warning).toHaveBeenCalledTimes(direction === "v3 to fallback v2" ? 1 : 0)
    expect(h.processes.slice(start).every(p => p.argv.includes("--agent-engine"))).toBe(true)
  } finally { await consumer?.stop(); warning.mockRestore(); await h.dispose() }
})

for (const tag of ["future", null, 0, false, ""]) test(`unknown engine tag ${JSON.stringify(tag)} is never treated as legacy v2`, async () => {
  const h = v3Harness({ engine: "v2", agent: undefined })
  persistSession(h.cwd, "future-session", "conversation", undefined, tag as any)
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, contextWindow: 10000, stall: { afterMs: 0 } })
    const result = await model.doStream(options)
    for await (const part of result.stream) expect(part.type).not.toBe("error")
    expect(h.processes[0]!.messages.some(m => m.method === "session/load")).toBe(false)
    expect(result.request?.body).toContain("foreign-result")
    expect(result.request?.body?.length).toBeLessThanOrEqual(40000)
    expect(loadPersistedSession(h.cwd, "conversation")?.engine).toBe("v2")
  } finally { await h.dispose() }
})

test("fallback reuses the prepared host-tools path with legacy wiring and never loads the v3 mapping", async () => {
  engineDefaults.value = "v3"
  const h = v3Harness({ engine: undefined }), warning = spyOn(console, "warn").mockImplementation(() => {})
  const prepared = spyOn(h.client, "createSessionToolsFilePath")
  persistSession(h.cwd, "old-v3", "conversation", "inline", "v3")
  h.handle((m, p) => {
    if (m.method === "initialize" && p.argv.includes("v3")) { p.reply(m.id, null); return true }
    if (m.method === "session/new" && p.argv.includes("v2")) {
      const bridge = m.params.mcpServers[0], path = bridge.args[bridge.args.indexOf("--tools") + 1]
      const file = JSON.parse(readFileSync(path, "utf8"))
      expect(file.tools[0].name).toBe("echo")
      expect(file.refreshOnCall).toBeUndefined()
      expect(file.laneGeneration).toBeUndefined()
      expect(file.ipcPort).toBe(h.client.getIpcPort())
      expect(file.ipcSecret).toBe(h.client.getIpcSecret())
      p.notify("_kiro.dev/commands/available", { sessionId: "v2-new", tools: [{ name: "echo", source: `mcp:${bridge.name}` }] })
      p.reply(m.id, { sessionId: "v2-new", modes: { currentModeId: "code", availableModes: [p.mode] }, models: { currentModelId: "model", availableModels: [] } })
      return true
    }
  })
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, contextWindow: 10000, stall: { afterMs: 0 } })
    const result = await model.doStream({ ...options, tools: [{ type: "function", name: "echo", inputSchema: { type: "object" } }] })
    for await (const part of result.stream) expect(part.type).not.toBe("error")
    expect(prepared).toHaveBeenCalledTimes(1)
    expect(h.processes.flatMap(p => p.messages).some(m => m.method === "session/load")).toBe(false)
    expect(result.request?.body).toContain("foreign-result")
    expect(loadPersistedSession(h.cwd, "conversation")).toMatchObject({ kiroSessionId: "v2-new", engine: "v2", agentName: "code" })
  } finally { prepared.mockRestore(); warning.mockRestore(); await h.dispose() }
})

test("cancellation during fallback startup is checked before resolved-engine session acquisition", async () => {
  engineDefaults.value = "v3"
  const h = v3Harness({ engine: undefined }), abort = new AbortController(), warning = spyOn(console, "warn").mockImplementation(() => {})
  h.handle((m, p) => {
    if (m.method !== "initialize") return
    if (p.argv.includes("v3")) { p.reply(m.id, null); return true }
    abort.abort()
  })
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } }), parts: any[] = []
    for await (const part of (await model.doStream({ ...options, abortSignal: abort.signal })).stream) parts.push(part)
    expect(parts.map(part => part.type)).toEqual(["error"])
    expect(parts[0].error.message).toBe("Request was cancelled by user")
    expect(h.client.startedToolless).toBe(true)
    expect(h.processes.flatMap(p => p.messages).some(m => m.method.startsWith("session/"))).toBe(false)
  } finally { warning.mockRestore(); await h.dispose() }
})

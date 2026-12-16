import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { createKiroAcp } from "../src/kiro-acp-provider"
import { loadPersistedSession, persistSession } from "../src/session-storage"
import { inlineAgentId } from "../src/kiro-engine"
import { v3Harness } from "./v3-fixtures"
import { deadline } from "./v3-call-fixture"

const tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]
const history: any[] = [{ role: "user", content: [{ type: "text", text: "remember pelican" }] },
{ role: "assistant", content: [{ type: "tool-call", toolCallId: "old", toolName: "echo", input: { key: "value" } }] },
{ role: "tool", content: [{ type: "tool-result", toolCallId: "old", toolName: "echo", output: { type: "text", value: "old-result" } }] },
{ role: "user", content: [{ type: "text", text: "continue" }] }]

for (const failure of ["held", "missing", "mode"]) test(`an initially usable session lost at prompt time recovers from ${failure} without a sticky error`, async () => {
  const h = v3Harness()
  persistSession(h.cwd, "saved", "conversation", inlineAgentId(h.client.getOptions()), "v3")
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    if (m.params.sessionId === "saved") {
      if (failure === "mode") p.notify("session/update", { sessionId: "saved", update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
      else
        p.stdout.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: m.id,
            error: {
              code: -32000,
              message: failure === "held" ? "Held elsewhere" : "Session 'saved' not found",
              data: { errorType: failure === "held" ? "SessionHeldElsewhereError" : "SessionNotFoundError" }
            }
          }) + "\n"
        )
    } else {
      p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "confirmed reply" } } })
      p.reply(m.id, { stopReason: "end_turn" })
    }
    return true
  })
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } }), parts: any[] = []
    for await (const part of (await model.doStream({ tools, prompt: history, headers: { "x-session-affinity": "conversation" } })).stream) parts.push(part)
    expect(parts.some(part => part.type === "error")).toBe(false)
    expect(parts.filter(part => part.type === "stream-start")).toHaveLength(1)
    expect(parts.some(part => part.type === "text-delta" && part.delta === "confirmed reply")).toBe(true)
    const requests = h.processes[0]!.messages.filter(m => m.method === "session/prompt")
    expect(requests).toHaveLength(2)
    expect(requests[1].params.sessionId).not.toBe("saved")
    expect(requests[1].params.prompt[0].text).toContain("Earlier tool call: echo")
    expect(requests[1].params.prompt[0].text).toContain("old-result")
  } finally { await h.dispose() }
})

for (const method of ["registry", "signal"]) test(`prompt recovery remains cancellable during replacement acquisition through ${method}`, async () => {
  const h = v3Harness(), abort = new AbortController()
  const provider = createKiroAcp({ cwd: h.cwd, engine: "v3", agent: "code", sessionId: "held", stall: { afterMs: 0 } })
  let pending: any, announce!: () => void
  const entered = new Promise<void>(resolve => { announce = resolve })
  await provider.getClient().start()
  h.handle((m, p) => {
    if (m.method === "session/new") { pending = { m, p }; announce(); return true }
    if (m.method === "session/prompt" && m.params.sessionId === "held") {
      p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "Held elsewhere", data: { errorType: "SessionHeldElsewhereError" } } }) + "\n")
      return true
    }
  })
  try {
    const result = await provider("model").doStream({ tools, prompt: [history.at(-1)!], abortSignal: abort.signal, headers: { "x-session-affinity": "conversation", "x-opencode-session-id": "host" } })
    const collected = (async () => { const parts: any[] = []; for await (const part of result.stream) parts.push(part); return parts })()
    await deadline(entered)
    if (method === "registry") expect(provider.cancelTurn({ sessionId: "host" })).toBe(true)
    else abort.abort()
    const mode = pending.m.params._meta.kiro.modeId
    pending.p.notify("_kiro/tools/didChange", { sessionId: "replacement", tags: [{ tag: `@${pending.m.params.mcpServers[0].name}/echo`, source: "mcp" }] })
    pending.p.reply(pending.m.id, { sessionId: "replacement", modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }] })
    const parts = await deadline(collected)
    expect(parts.some(part => part.type === "error" && part.error.message.includes("cancel"))).toBe(true)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt").map(m => m.params.sessionId)).toEqual(["held"])
    expect(provider.cancelTurn({ sessionId: "host" })).toBe(false)
  } finally { await provider.shutdown(); await h.dispose() }
})

test("tool calls forwarded through prompt recovery retain their replacement delivery owner", async () => {
  const h = v3Harness()
  persistSession(h.cwd, "saved", "conversation", inlineAgentId(h.client.getOptions()), "v3")
  let held: Promise<Response> | undefined
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    if (m.params.sessionId === "saved") {
      p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "Held elsewhere", data: { errorType: "SessionHeldElsewhereError" } } }) + "\n")
      return true
    }
    const binding = Reflect.get(h.client, "sessionMcpEntries").get(m.params.sessionId)[0], path = binding.args[binding.args.indexOf("--tools") + 1]
    const file = JSON.parse(readFileSync(path, "utf8")), ipc = h.client.getIPCServer()!
    p.notify("session/update", {
      sessionId: m.params.sessionId,
      update: { sessionUpdate: "tool_call", toolCallId: "kiro-call", toolName: "echo", rawInput: {}, _meta: { kiro: { serverName: binding.name } } }
    })
    p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 1 } } } })
    held = fetch(`http://127.0.0.1:${ipc.getPort()}/tool/pending`, {
      method: "POST",
      headers: { authorization: `Bearer ${ipc.getSecret()}` },
      body: JSON.stringify({ callId: "replacement-call", toolName: "echo", args: {}, laneId: path, laneGeneration: file.laneGeneration })
    })
    void held.then(async response => {
      const result = await response.json() as any
      if (result.status === "success") {
        p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "continued reply" } } })
        p.reply(m.id, { stopReason: "end_turn" })
      }
    }).catch(() => {})
    return true
  })
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } }), parts: any[] = []
    const options = { tools, headers: { "x-session-affinity": "conversation" } }
    for await (const part of (await model.doStream({ ...options, prompt: history })).stream) parts.push(part)
    expect(parts.some(part => part.type === "tool-call" && part.toolCallId === "replacement-call")).toBe(true)
    expect(parts.some(part => part.type === "error")).toBe(false)
    const prompt = [...history, { role: "assistant", content: [{ type: "tool-call", toolCallId: "replacement-call", toolName: "echo", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "replacement-call", toolName: "echo", output: { type: "text", value: "done" } }] }]
    const resumed: any[] = []
    for await (const part of (await model.doStream({ ...options, prompt: prompt as any })).stream) resumed.push(part)
    expect(resumed.some(part => part.type === "text-delta" && part.delta === "continued reply")).toBe(true)
    expect(h.client.getIPCServer()!.hasRetiredCall("replacement-call")).toBe(false)
  } finally { await h.dispose(); await held?.catch(() => {}) }
})

test("exhausting the retry bound still retires the last unconfirmed session instead of making failure sticky", async () => {
  const h = v3Harness()
  let failing = true
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    if (failing) p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "Held elsewhere", data: { errorType: "SessionHeldElsewhereError" } } }) + "\n")
    else {
      p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "confirmed now" } } })
      p.reply(m.id, { stopReason: "end_turn" })
    }
    return true
  })
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    const options = { tools, prompt: history, headers: { "x-session-affinity": "conversation" } }
    const failed: any[] = []
    for await (const part of (await model.doStream(options)).stream) failed.push(part)
    expect(failed.some(part => part.type === "error")).toBe(true)
    const old = h.processes[0]!.messages.filter(m => m.method === "session/prompt").map(m => m.params.sessionId)
    expect(old).toHaveLength(2)
    expect(loadPersistedSession(h.cwd, "conversation")).toBeNull()
    for (const id of old) expect(h.client.getResidentSession(id)).toBeUndefined()
    failing = false
    const good: any[] = []
    for await (const part of (await model.doStream(options)).stream) good.push(part)
    expect(good.some(part => part.type === "text-delta" && part.delta === "confirmed now")).toBe(true)
    expect(old).not.toContain(loadPersistedSession(h.cwd, "conversation")!.kiroSessionId)
  } finally { await h.dispose() }
})

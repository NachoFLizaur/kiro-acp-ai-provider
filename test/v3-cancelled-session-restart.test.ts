import { expect } from "bun:test"
import { readFileSync } from "node:fs"
import { isolatedTests } from "./v3-contract-process"
import { hashPromptMessages, interceptSessionAffinity } from "../src/session-affinity"
import { createKiroAcp } from "../src/kiro-acp-provider"
import { loadPersistedSession } from "../src/session-storage"
import { v3Harness } from "./v3-fixtures"

const test = isolatedTests(import.meta.url)
const tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]
const user = (text: string): any => ({ role: "user", content: [{ type: "text", text }] })
const prefix: any[] = [user("first"), { role: "assistant", content: [{ type: "tool-call", toolCallId: "held", toolName: "echo", input: {} }] },
{ role: "tool", content: [{ type: "tool-result", toolCallId: "held", toolName: "echo", output: { type: "text", value: "late" } }] }]

test("a persisted tool-result prefix followed by a new query does not request reset", () => {
  const result = interceptSessionAffinity({ headers: { "x-session-affinity": "conversation" }, tools, prompt: [...prefix, user("next")] }, new Map(), {
    load: () => hashPromptMessages(prefix),
    save() {},
    canRestoreToolResults: () => true
  })
  expect(result.headers?.["x-session-reset"]).toBeUndefined()
  const changed = interceptSessionAffinity({ headers: { "x-session-affinity": "conversation" }, tools, prompt: [user("changed"), ...prefix.slice(1), user("next")] }, new Map(), {
    load: () => hashPromptMessages(prefix),
    save() {}
  })
  expect(changed.headers?.["x-session-reset"]).toBe("true")
  const midTurn = interceptSessionAffinity({ headers: { "x-session-affinity": "conversation" }, tools, prompt: [...prefix, user("next")] }, new Map(), {
    load: () => hashPromptMessages(prefix.slice(0, 1)),
    save() {}
  })
  expect(midTurn.headers?.["x-session-reset"]).toBe("true")
})

for (const submitLate of [true, false]) test(`healthy host cancellation keeps its mapping and restart loads, late result submitted=${submitLate}`, async () => {
  const h = v3Harness(), provider = createKiroAcp({ cwd: h.cwd, engine: "v3", agent: "code", stall: { afterMs: 0 } })
  const client = provider.getClient(), headers = { "x-session-affinity": "conversation", "x-opencode-session-id": "host" }
  let promptId = 0, previous = "", held: Promise<Response> | undefined
  let restarted: ReturnType<typeof createKiroAcp> | undefined
  h.handle((m, p) => {
    if (m.method === "session/cancel") { p.reply(promptId, { stopReason: "cancelled" }); return true }
    if (m.method !== "session/prompt") return
    if (previous) {
      p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "AFTER" } } })
      p.reply(m.id, { stopReason: "end_turn" }); return true
    }
    previous = m.params.sessionId; promptId = m.id
    const server = client.getIPCServer()!, binding = Reflect.get(client, "sessionMcpEntries").get(previous)[0]
    const path = binding.args[binding.args.indexOf("--tools") + 1], generation = JSON.parse(readFileSync(path, "utf8")).laneGeneration
    p.notify("session/update", {
      sessionId: previous,
      update: { sessionUpdate: "tool_call", toolCallId: "native-call", toolName: "echo", rawInput: {}, _meta: { kiro: { serverName: binding.name } } }
    })
    p.notify("session/update", { sessionId: previous, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 1 } } } })
    held = fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.getSecret()}` },
      body: JSON.stringify({ callId: "held", toolName: "echo", laneId: path, laneGeneration: generation })
    })
    return true
  })
  try {
    const model = provider("model"), first = await model.doStream({ tools, headers, prompt: [user("first")] })
    for await (const _ of first.stream) {}
    expect(provider.cancelTurn({ sessionId: "host" })).toBe(true)
    expect((await (await held!).json() as any).code).toBe("TOOL_CANCELLED")
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(client.sessionUsable(previous, "prompt")).toBe(true)
    expect(loadPersistedSession(h.cwd, "conversation")?.kiroSessionId).toBe(previous)
    if (submitLate) {
      const late = await model.doStream({ tools, headers, prompt: prefix })
      for await (const _ of late.stream) {}
    }
    expect(loadPersistedSession(h.cwd, "conversation")?.kiroSessionId).toBe(previous)
    await provider.shutdown()
    restarted = createKiroAcp({ cwd: h.cwd, engine: "v3", agent: "code", stall: { afterMs: 0 } })
    const before = h.processes.length, result = await restarted("model").doStream({ tools, headers, prompt: [...prefix, user("next")] })
    for await (const part of result.stream) expect(part.type).not.toBe("error")
    const messages = h.processes.slice(before).flatMap(p => p.messages)
    expect(messages.some(m => m.method === "session/load" && m.params.sessionId === previous)).toBe(true)
    expect(messages.some(m => m.method === "session/prompt" && m.params.sessionId !== previous)).toBe(false)
    expect(result.request?.body).not.toContain("<context>")
  } finally { await restarted?.shutdown(); await provider.shutdown(); await h.dispose(); await held?.catch(() => {}) }
})

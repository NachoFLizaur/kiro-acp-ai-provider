import { expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { loadPersistedSession, persistSession } from "../src/session-storage"
import { inlineAgentId } from "../src/kiro-engine"
import { retireSession } from "../src/v3-turn-recovery"
import { v3Harness } from "./v3-fixtures"

const history: any[] = [{ role: "user", content: [{ type: "text", text: "old memory" }] },
  { role: "assistant", content: [{ type: "tool-call", toolCallId: "old-call", toolName: "echo", input: { x: 1 } }] },
  { role: "tool", content: [{ type: "tool-result", toolCallId: "old-call", toolName: "echo", output: { type: "text", value: "old-result" } }] },
  { role: "user", content: [{ type: "text", text: "continue" }] }]
const tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]

for (const cause of ["missing", "held", "mode", "not-found"]) test(`v3 abandons an unconfirmed ${cause} load and replays once on a confirmed replacement`, async () => {
  const h = v3Harness()
  persistSession(h.cwd, "saved", "conversation", inlineAgentId(h.client.getOptions()), "v3")
  h.handle((m, p) => {
    if (m.method !== "session/load") return
    expect(m.params._meta.kiro.requireExisting).toBe(true)
    if (cause === "mode") {
      p.reply(m.id, { sessionId: "saved", modes: { currentModeId: "vibe" }, configOptions: [{ id: "mode", currentValue: "vibe" }] })
    } else if (cause === "not-found") {
      p.notify("_kiro/customAgent/not_found", { sessionId: "saved" })
      p.reply(m.id, {})
    } else p.error(m.id, -32000, cause === "held" ? "SessionHeldElsewhereError" : "not found")
    return true
  })
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, sessionId: "saved", contextWindow: 10000, stall: { afterMs: 0 } })
    for (let round = 0; round < 2; round++) {
      const longHistory = [...Array.from({ length: 200 }, (_, index) => [
        { role: "user", content: [{ type: "text", text: `old-${index} ${"x".repeat(300)}` }] },
        { role: "assistant", content: [{ type: "text", text: "y".repeat(300) }] },
      ]).flat(), ...history]
      const result = await model.doStream({ prompt: longHistory as any, tools, headers: { "x-session-affinity": "conversation" } })
      for await (const part of result.stream) expect(part.type).not.toBe("error")
      if (round === 0) {
        expect(result.request?.body).toContain("Earlier tool call: echo")
        expect(result.request?.body).toContain("old-result")
        expect(result.request?.body?.length).toBeLessThanOrEqual(40000)
        expect(result.request?.body).toContain("[Earlier conversation truncated.]")
      }
    }
    const messages = h.processes[0]!.messages
    expect(messages.filter(m => m.method === "session/load")).toHaveLength(1)
    expect(messages.filter(m => m.method === "session/close" && m.params.sessionId === "saved")).toHaveLength(1)
    expect(messages.filter(m => m.method === "session/set_mode")).toEqual([])
    expect(messages.filter(m => m.method === "session/prompt").every(m => m.params.sessionId !== "saved")).toBe(true)
    expect(loadPersistedSession(h.cwd, "conversation")).toMatchObject({ engine: "v3", supersededSessionId: "saved" })
  } finally { await h.dispose() }
})

test("cancellation during replacement acquisition closes the reply and never prompts it", async () => {
  const h = v3Harness(), abort = new AbortController()
  let announce!: () => void, pending: any
  const entered = new Promise<void>(resolve => { announce = resolve })
  await h.client.start()
  h.handle((m, p) => {
    if (m.method !== "session/new") return
    pending = { m, p }; announce(); return true
  })
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    const running = model.doStream({ prompt: history, abortSignal: abort.signal })
    await entered
    abort.abort()
    const mode = pending.m.params._meta.kiro.modeId
    pending.p.notify("_kiro/tools/didChange", { sessionId: "cancelled-new", tags: [] })
    pending.p.reply(pending.m.id, { sessionId: "cancelled-new", modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }] })
    const parts: any[] = []
    for await (const part of (await running).stream) parts.push(part)
    expect(parts.map(part => part.type)).toEqual(["error"])
    expect(parts[0].error.message).toBe("Request was cancelled by user")
    expect(h.processes[0]!.messages.some(m => m.method === "session/prompt")).toBe(false)
    expect(h.processes[0]!.messages.some(m => m.method === "session/close" && m.params.sessionId === "cancelled-new")).toBe(true)
  } finally { await h.dispose() }
})

test("retirement drops native/registry/bridge/lane state and only its still-owned saved mapping", async () => {
  const h = v3Harness()
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    for await (const _ of (await model.doStream({ prompt: history, tools, headers: { "x-session-affinity": "conversation" } })).stream) {}
    const saved = loadPersistedSession(h.cwd, "conversation")!, id = saved.kiroSessionId, path = h.client.getSessionToolsFilePath(id)!
    expect(existsSync(path)).toBe(true)
    expect(JSON.parse(readFileSync(path, "utf8")).laneGeneration).toBeDefined()
    await retireSession(h.client, id)
    expect(loadPersistedSession(h.cwd, "conversation")).toBeNull()
    expect(existsSync(path)).toBe(false)
    expect(h.client.getResidentSession(id)).toBeUndefined()
    expect(h.client.getLaneRouter()!.getLaneCount()).toBe(0)
    expect(Reflect.get(model, "sessionToolsFiles").has(id)).toBe(false)
    persistSession(h.cwd, "replacement", "conversation", "different", "v3")
    await retireSession(h.client, id, { affinityId: "conversation" })
    expect(loadPersistedSession(h.cwd, "conversation")?.kiroSessionId).toBe("replacement")
    expect(h.processes[0]!.messages.filter(m => m.method === "session/close" && m.params.sessionId === id)).toHaveLength(1)
  } finally { await h.dispose() }
})

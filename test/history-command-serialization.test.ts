import { expect, spyOn } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { loadPersistedSession } from "../src/session-storage"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"
import { isolatedTests } from "./v3-contract-process"
import { withConversationLock } from "../src/conversation-lock"
import { sessionNeedsRecovery } from "../src/v3-turn-recovery"
import { KiroACPError } from "../src/acp-errors"

const test = isolatedTests(import.meta.url)
const tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]
const user = (text: string): any => ({ role: "user", content: [{ type: "text", text }] })

test("clear cannot overtake prompt setup and old recovery cannot replay into its replacement", async () => {
  const h = v3Harness(), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } }), headers = { "x-session-affinity": "conversation" }
  let resume = () => {}, entered!: () => void, running: Promise<any> | undefined, clear: Promise<any> | undefined
  const gate = new Promise<void>(resolve => { resume = resolve }), reached = new Promise<void>(resolve => { entered = resolve })
  let setup: ReturnType<typeof spyOn> | undefined
  try {
    for await (const _ of (await model.doStream({ tools, headers, prompt: [user("OLD HISTORY")] })).stream) {}
    const old = loadPersistedSession(h.cwd, "conversation")!.kiroSessionId
    const original = Reflect.get(model, "ensureModel").bind(model)
    setup = spyOn(model as any, "ensureModel").mockImplementation(async session => { entered(); await gate; return original(session) })
    h.handle((message, process) => {
      if (message.method !== "session/prompt") return
      if (message.params.sessionId === old)
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "Session lost", data: { errorType: "SessionNotFoundError" } } }) + "\n")
      else process.reply(message.id, { stopReason: "end_turn" })
      return true
    })
    running = model.doStream({ tools, headers, prompt: [user("OLD HISTORY"), { role: "assistant", content: [{ type: "text", text: "OLD ANSWER" }] }, user("racing query")] })
    await reached
    let settled = false
    clear = h.client.executeCommand(old, "clear").then(result => { settled = true; return result })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(settled).toBe(false)
    resume()
    const result = await running, cleared = await clear
    const parts: any[] = []
    for await (const part of result.stream) parts.push(part)
    expect(cleared.success).toBe(true)
    expect(parts.some(part => part.type === "error" && /cleared/i.test(part.error?.message))).toBe(true)
    expect(h.processes.flatMap(process => process.messages).filter(message => message.method === "session/prompt")).toHaveLength(2)
    setup.mockRestore(); setup = undefined
    const next = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    const after = await next.doStream({ tools, headers, prompt: [user("OLD HISTORY"), { role: "assistant", content: [{ type: "text", text: "OLD ANSWER" }] }, user("NEW QUERY")] })
    for await (const _ of after.stream) {}
    expect(after.request?.body).not.toContain("OLD HISTORY")
    expect(after.request?.body).not.toContain("OLD ANSWER")
  } finally { resume(); setup?.mockRestore(); await running?.catch(() => {}); await clear?.catch(() => {}); await h.dispose() }
})

test("compact refuses a running prompt", async () => {
  const h = v3Harness()
  let running: Promise<any> | undefined
  try {
    await h.client.start()
    const session = await h.client.createSession()
    h.handle((message, process) => {
      if (message.method === "session/prompt") return true
      if (message.method === "_kiro/session/compact") { process.reply(message.id, { success: true }); return true }
    })
    running = h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} }).catch(error => error)
    await expect(h.client.executeCommand(session.sessionId, "compact")).rejects.toThrow("progress")
    expect(h.processes[0]!.messages.some(message => message.method === "_kiro/session/compact")).toBe(false)
  } finally { await h.dispose(); await running }
})

test("compact waits until an in-progress clear finishes", async () => {
  const h = v3Harness()
  let release = () => {}, entered!: () => void
  const reached = new Promise<void>(resolve => { entered = resolve })
  try {
    await h.client.start()
    const session = await h.client.createSession()
    h.handle((message, process) => {
      if (message.method === "_kiro/session/compact") { process.reply(message.id, { success: true }); return true }
      if (message.method !== "session/new") return
      release = () => {
        const sid = "cleared", mode = message.params._meta.kiro.modeId
        process.notify("_kiro/tools/didChange", { sessionId: sid, tags: message.params.mcpServers.map((server: any) => ({ tag: `@${server.name}/echo`, source: "mcp" })) })
        process.reply(message.id, { sessionId: sid, modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }, ...v3ConfigOptions()] })
      }
      entered(); return true
    })
    const clearing = h.client.executeCommand(session.sessionId, "clear")
    await reached
    let settled = false
    const compacting = h.client.executeCommand(session.sessionId, "compact").then(result => { settled = true; return result })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(settled).toBe(false)
    release()
    await clearing
    expect((await compacting).success).toBe(true)
  } finally { release(); await h.dispose() }
})

test("an in-flight compact refuses prompts and clears until Kiro answers", async () => {
  const h = v3Harness()
  let release = () => {}, entered!: () => void
  const reached = new Promise<void>(resolve => { entered = resolve })
  try {
    await h.client.start()
    const session = await h.client.createSession()
    h.handle((message, process) => {
      if (message.method !== "_kiro/session/compact") return
      release = () => process.reply(message.id, { success: true })
      entered(); return true
    })
    const compacting = h.client.executeCommand(session.sessionId, "compact")
    await reached
    await expect(h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })).rejects.toThrow("compacted")
    expect(() => h.client.assertSessionIdle(session.sessionId)).toThrow("compacted")
    expect(h.processes[0]!.messages.some(message => message.method === "session/prompt")).toBe(false)
    release()
    expect((await compacting).success).toBe(true)
    expect(() => h.client.assertSessionIdle(session.sessionId)).not.toThrow()
  } finally { release(); await h.dispose() }
})

test("a clear during host-keyed effort setup refuses the old prompt without replay", async () => {
  const h = v3Harness()
  let release = () => {}, entered!: () => void, setup: ReturnType<typeof spyOn> | undefined
  const gate = new Promise<void>(resolve => { release = resolve }), reached = new Promise<void>(resolve => { entered = resolve })
  try {
    await h.client.start()
    const old = await h.client.createSession()
    const model = new KiroACPLanguageModel("model", { client: h.client, sessionId: old.sessionId })
    setup = spyOn(model as any, "ensureEffort").mockImplementation(async () => { entered(); await gate })
    const running = model.doStream({ headers: { "x-opencode-session-id": "owner" }, prompt: [user("old query")] }).catch(error => error)
    await reached
    expect((await h.client.executeCommand(old.sessionId, "clear")).success).toBe(true)
    const created = h.processes.flatMap(process => process.messages).filter(message => message.method === "session/new").length
    release()
    const error = await running
    expect(error).toBeInstanceOf(KiroACPError)
    expect(error.data?.reason).toBe("session-cleared")
    expect(h.processes.flatMap(process => process.messages).filter(message => message.method === "session/prompt")).toHaveLength(0)
    expect(h.processes.flatMap(process => process.messages).filter(message => message.method === "session/new")).toHaveLength(created)
  } finally { release(); setup?.mockRestore(); await h.dispose() }
})

test("a request queued before clear rechecks its history boundary inside the host lock", async () => {
  const h = v3Harness()
  let release = () => {}, entered!: () => void
  const gate = new Promise<void>(resolve => { release = resolve }), reached = new Promise<void>(resolve => { entered = resolve })
  try {
    await h.client.start()
    const old = await h.client.createSession()
    const model = new KiroACPLanguageModel("model", { client: h.client, sessionId: old.sessionId })
    const holding = withConversationLock(h.client, "host:owner", undefined, async () => { entered(); await gate })
    await reached
    const running = model.doStream({
      headers: { "x-opencode-session-id": "owner", "x-session-reset": "true" },
      prompt: [user("OLD HISTORY"), { role: "assistant", content: [{ type: "text", text: "OLD ANSWER" }] }, user("new query")]
    })
    expect((await h.client.executeCommand(old.sessionId, "clear")).success).toBe(true)
    release(); await holding
    const result = await running
    for await (const _ of result.stream) {}
    expect(result.request?.body).toContain("new query")
    expect(result.request?.body).not.toContain("OLD HISTORY")
    expect(result.request?.body).not.toContain("OLD ANSWER")
  } finally { release(); await h.dispose() }
})

test("an explicitly cleared session is not recoverable even after its registry entry is forgotten", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const old = await h.client.createSession()
    await h.client.executeCommand(old.sessionId, "clear")
    expect(sessionNeedsRecovery(h.client, old.sessionId, new KiroACPError("cleared", -1, { reason: "session-cleared" }))).toBe(false)
    expect(sessionNeedsRecovery(h.client, old.sessionId, new KiroACPError("lost", -1))).toBe(true)
  } finally { await h.dispose() }
})

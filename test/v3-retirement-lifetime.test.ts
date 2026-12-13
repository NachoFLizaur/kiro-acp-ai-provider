import { expect, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { inlineAgentId } from "../src/kiro-engine"
import { loadPersistedSession, persistSession } from "../src/session-storage"
import { retireSession } from "../src/v3-turn-recovery"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

for (const operation of ["load", "config"]) test(`a late ${operation} reply cannot recreate a retired registration`, async () => {
  const h = v3Harness()
  await h.client.start()
  const session = await h.client.createSession()
  let pending: any, announce!: () => void
  const entered = new Promise<void>(resolve => { announce = resolve })
  h.handle((m, p) => {
    if (m.method !== (operation === "load" ? "session/load" : "session/set_config_option")) return
    pending = { m, p }; announce(); return true
  })
  try {
    const running = (operation === "load" ? h.client.loadSession(session.sessionId) : h.client.setModel(session.sessionId, "other")).catch(error => error)
    await entered
    await retireSession(h.client, session.sessionId)
    pending.p.reply(pending.m.id, { sessionId: session.sessionId, modes: { currentModeId: inlineAgentId(h.client.getOptions()) }, configOptions: v3ConfigOptions() })
    expect(await running).toBeInstanceOf(Error)
    expect(h.client.getResidentSession(session.sessionId)).toBeUndefined()
    expect(Reflect.get(h.client, "v3Sessions").get(session.sessionId)).toBeUndefined()
    expect(Reflect.get(h.client, "sessionMcpEntries").has(session.sessionId)).toBe(false)
    await expect(h.client.loadSession(session.sessionId)).rejects.toMatchObject({ modeCause: "closed-session" })
    await expect(h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })).rejects.toBeInstanceOf(Error)
  } finally { await h.dispose() }
})

test("retirement refuses use immediately while native close acknowledgement is still pending", async () => {
  const h = v3Harness()
  await h.client.start()
  const session = await h.client.createSession()
  let confirm = () => {}
  h.handle((m, p) => {
    if (m.method !== "session/close") return
    confirm = () => p.reply(m.id, {}); return true
  })
  let closing: Promise<void> | undefined
  try {
    closing = retireSession(h.client, session.sessionId)
    expect(h.client.getResidentSession(session.sessionId)).toBeUndefined()
    await expect(h.client.loadSession(session.sessionId)).rejects.toMatchObject({ modeCause: "closed-session" })
    await expect(h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })).rejects.toBeInstanceOf(Error)
    confirm(); await closing
  } finally { confirm(); await closing; await h.dispose() }
})

test("a superseded configured id stays superseded when a new model reads the saved replacement", async () => {
  const h = v3Harness()
  persistSession(h.cwd, "configured", "conversation", inlineAgentId(h.client.getOptions()), "v3")
  h.handle((m, p) => {
    if (m.method !== "session/load" || m.params.sessionId !== "configured") return
    p.error(m.id, -32000, "not found"); return true
  })
  try {
    const options = { prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "hello" }] }], headers: { "x-session-affinity": "conversation" } }
    const first = new KiroACPLanguageModel("model", { client: h.client, sessionId: "configured", stall: { afterMs: 0 } })
    for await (const _ of (await first.doStream(options)).stream) {}
    const saved = loadPersistedSession(h.cwd, "conversation")!
    expect(saved.supersededSessionId).toBe("configured")
    await h.client.stop()
    const second = new KiroACPLanguageModel("model", { client: h.client, sessionId: "configured", stall: { afterMs: 0 } })
    for await (const part of (await second.doStream(options)).stream) expect(part.type).not.toBe("error")
    expect(h.processes.flatMap(p => p.messages).filter(m => m.method === "session/load" && m.params.sessionId === "configured")).toHaveLength(1)
    expect(loadPersistedSession(h.cwd, "conversation")?.supersededSessionId).toBe("configured")
  } finally { await h.dispose() }
})

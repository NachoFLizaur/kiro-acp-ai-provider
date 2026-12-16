import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { getSessionFilePath, loadPersistedSession, loadPromptHashes, persistPromptHashes, persistSession } from "../src/session-storage"
import { v3Harness } from "./v3-fixtures"
import { isolatedTests } from "./v3-contract-process"

const isolated = isolatedTests(import.meta.url)

const tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]
const headers = { "x-session-affinity": "conversation" }

for (const reply of [{}, { success: true }, { success: false }, { success: "invalid" }]) test(`v3 compaction uses its native method and validates ${JSON.stringify(reply)}`, async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const session = await h.client.createSession()
    const delivery = h.client.openInstructionDelivery(session.sessionId, "system")
    h.client.acknowledgeInstructionDelivery(delivery, "end_turn")
    expect(h.client.needsInstructions(session.sessionId, "system")).toBe(false)
    h.handle((m, p) => {
      if (m.method !== "_kiro/session/compact") return
      if (reply.success !== false && reply.success !== "invalid")
        p.notify("session/update", { sessionId: session.sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "summarization_completed" } } } })
      p.reply(m.id, reply); return true
    })
    if (reply.success === "invalid") await expect(h.client.executeCommand(session.sessionId, "compact")).rejects.toThrow("success")
    else {
      expect((await h.client.executeCommand(session.sessionId, "compact")).success).toBe(reply.success !== false)
      expect(h.client.needsInstructions(session.sessionId, "system")).toBe(reply.success !== false)
    }
    expect(h.processes[0]!.messages.filter(m => m.method === "_kiro/session/compact")).toHaveLength(1)
    expect(h.processes[0]!.messages.some(m => m.method === "_kiro.dev/commands/execute")).toBe(false)
  } finally { await h.dispose() }
})

test("busy clear refuses locally and explicit close rejects the running prompt with session-closed", async () => {
  const h = v3Harness()
  let running: Promise<any> | undefined
  try {
    await h.client.start()
    const session = await h.client.createSession()
    h.handle(m => m.method === "session/prompt")
    running = h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} }).catch(error => error)
    const before = h.processes[0]!.messages.length
    await expect(h.client.executeCommand(session.sessionId, "clear")).rejects.toMatchObject({ data: { reason: "session-busy" } })
    expect(h.processes[0]!.messages).toHaveLength(before)
    await h.client.closeSession(session.sessionId)
    expect(await running).toMatchObject({ message: "Session was closed", data: { reason: "session-closed" } })
  } finally { await h.dispose(); await running }
})

test("explicit close owns the error even if Kiro answers cancellation synchronously", async () => {
  const h = v3Harness()
  let promptId = 0
  try {
    await h.client.start()
    const session = await h.client.createSession()
    h.handle((m, p) => {
      if (m.method === "session/prompt") { promptId = m.id; return true }
      if (m.method === "session/cancel") { p.reply(promptId, { stopReason: "cancelled" }); return true }
    })
    const running = h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} }).catch(error => error)
    await h.client.closeSession(session.sessionId)
    expect(await running).toMatchObject({ message: "Session was closed", data: { reason: "session-closed" } })
  } finally { await h.dispose() }
})

for (const invalidated of [false, true]) test(`clear rebinds an empty replacement after invalidation=${invalidated}`, async () => {
  const h = v3Harness()
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    for await (const _ of (await model.doStream({ tools, headers, prompt: [{ role: "user", content: [{ type: "text", text: "OLD HISTORY" }] }] })).stream) {}
    const previous = loadPersistedSession(h.cwd, "conversation")!.kiroSessionId
    if (invalidated) h.processes[0]!.notify("session/update", { sessionId: previous, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
    const before = h.processes[0]!.messages.filter(m => m.method === "session/prompt").length
    const replacement = (await h.client.executeCommand(previous, "clear")).data?.sessionId
    expect(typeof replacement).toBe("string")
    expect(replacement).not.toBe(previous)
    expect(loadPersistedSession(h.cwd, "conversation")).toMatchObject({ kiroSessionId: replacement, engine: "v3", cleared: true })
    expect(h.client.sessionUsable(replacement as string, "tool")).toBe(true)
    const payload = h.processes[0]!.messages.filter(m => m.method === "session/new").at(-1).params
    expect(payload._meta.kiro.customAgents[0].prompt.length).toBeGreaterThan(0)
    expect(payload._meta.kiro.customAgents[0].includeMcpJson).toBe(false)
    expect(payload._meta.kiro.customAgents[0].tools).toEqual([`@${payload.mcpServers[0].name}`])
    const file = JSON.parse(readFileSync(h.client.getSessionToolsFilePath(replacement as string)!, "utf8"))
    expect(file.tools[0].name).toBe("echo")
    expect(file.refreshOnCall).toBe(true)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toHaveLength(before)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/close" && m.params.sessionId === previous)).toHaveLength(1)
    const next = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    const result = await next.doStream({ tools, headers, prompt: [
        { role: "user", content: [{ type: "text", text: "OLD HISTORY" }] }, { role: "assistant", content: [{ type: "text", text: "OLD ANSWER" }] },
        { role: "user", content: [{ type: "text", text: "NEW QUESTION" }] },
      ] })
    for await (const part of result.stream) expect(part.type).not.toBe("error")
    expect(result.request?.body).toContain("NEW QUESTION")
    expect(result.request?.body).not.toContain("OLD HISTORY")
    expect(result.request?.body).not.toContain("OLD ANSWER")
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt").at(-1).params.sessionId).toBe(replacement)
  } finally { await h.dispose() }
})

isolated("clear rewrites all saved aliases after the request model is collected, preserving unrelated and v2 rows", async () => {
  const h = v3Harness()
  try {
    const weak = await (async () => {
      const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
      for await (const _ of (await model.doStream({ tools, headers, prompt: [{ role: "user", content: [{ type: "text", text: "OLD HISTORY" }] }] })).stream) {}
      return new WeakRef(model)
    })()
    for (let i = 0; i < 5; i++) { await new Promise<void>(resolve => setImmediate(resolve)); Bun.gc(true) }
    expect(weak.deref()).toBeUndefined()
    const saved = loadPersistedSession(h.cwd, "conversation")!, previous = saved.kiroSessionId
    persistSession(h.cwd, previous, "alias", saved.agentName, "v3")
    persistPromptHashes(h.cwd, "alias", ["old-hash"])
    persistSession(h.cwd, "unrelated", "unrelated", "code", "v3")
    persistSession(h.cwd, previous, "v2-row", "code", "v2")
    const untouched = readFileSync(getSessionFilePath(h.cwd, "unrelated"), "utf8"), v2 = readFileSync(getSessionFilePath(h.cwd, "v2-row"), "utf8")
    const replacement = (await h.client.executeCommand(previous, "clear")).data!.sessionId
    for (const affinity of ["conversation", "alias"]) {
      expect(loadPersistedSession(h.cwd, affinity)).toMatchObject({ kiroSessionId: replacement, engine: "v3", cleared: true, supersededSessionId: previous })
      expect(loadPromptHashes(h.cwd, affinity)).toEqual([])
    }
    expect(readFileSync(getSessionFilePath(h.cwd, "unrelated"), "utf8")).toBe(untouched)
    expect(readFileSync(getSessionFilePath(h.cwd, "v2-row"), "utf8")).toBe(v2)
  } finally { await h.dispose() }
})

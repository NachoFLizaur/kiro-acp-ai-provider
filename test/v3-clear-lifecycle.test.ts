import { expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { ACPClient } from "../src/acp-client"
import { createKiroAcp } from "../src/kiro-acp-provider"
import { hashPromptMessages } from "../src/session-affinity"
import { getSessionFilePath, loadPersistedSession, loadPromptHashes, persistPromptHashes, persistSession } from "../src/session-storage"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"
import { deadline } from "./v3-call-fixture"
import { lostTurnFixture } from "./v3-lost-turn-fixture"

const tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]
const headers = { "x-session-affinity": "conversation" }
const old: any[] = [{ role: "user", content: [{ type: "text", text: "OLD HISTORY" }] }, { role: "assistant", content: [{ type: "text", text: "OLD ANSWER" }] }]

test("clear wins an invalidation during replacement setup and blocks prompts until the old close settles", async () => {
  const h = v3Harness()
  let pending: any, announce!: () => void, confirm = () => {}, clearing: ReturnType<typeof h.client.executeCommand> | undefined
  const entered = new Promise<void>(resolve => { announce = resolve })
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    for await (const _ of (await model.doStream({ tools, headers, prompt: [old[0]] })).stream) {}
    const previous = loadPersistedSession(h.cwd, "conversation")!.kiroSessionId
    h.handle((m, p) => {
      if (m.method === "session/new") { pending = { m, p }; announce(); return true }
      if (m.method === "session/close" && m.params.sessionId === previous) { confirm = () => p.reply(m.id, {}); return true }
    })
    clearing = h.client.executeCommand(previous, "clear")
    await deadline(entered)
    h.processes[0]!.notify("session/update", { sessionId: previous, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
    await expect(model.doStream({ tools, headers, prompt: [...old, { role: "user", content: [{ type: "text", text: "racing request" }] }] })).rejects.toMatchObject({
      data: { reason: "session-busy" }
    })
    const mode = pending.m.params._meta.kiro.modeId
    pending.p.notify("_kiro/tools/didChange", { sessionId: "replacement", tags: [{ tag: `@${pending.m.params.mcpServers[0].name}/echo`, source: "mcp" }] })
    pending.p.reply(pending.m.id, { sessionId: "replacement", modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }, ...v3ConfigOptions()] })
    await new Promise<void>(resolve => setImmediate(resolve))
    await expect(h.client.prompt({ sessionId: "replacement", prompt: [], onUpdate() {} })).rejects.toMatchObject({ data: { reason: "session-busy" } })
    confirm()
    expect((await deadline(clearing)).data?.sessionId).toBe("replacement")
    expect(loadPersistedSession(h.cwd, "conversation")?.kiroSessionId).toBe("replacement")
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toHaveLength(1)
  } finally { confirm(); await clearing?.catch(() => {}); await h.dispose() }
})

for (const full of [false, true]) test(`post-clear recovery never resurrects pre-clear history, first request full=${full}`, async () => {
  const h = v3Harness()
  const affinityPrompts = new Map<string, string[]>()
  const config = { client: h.client, stall: { afterMs: 0 }, affinityPrompts,
    affinityStore: { load: (key: string) => loadPromptHashes(h.cwd, key) ?? undefined, save: (key: string, hashes: string[]) => persistPromptHashes(h.cwd, key, hashes) } }
  try {
    const first = new KiroACPLanguageModel("model", config)
    for await (const _ of (await first.doStream({ tools, headers, prompt: [old[0]] })).stream) {}
    const previous = loadPersistedSession(h.cwd, "conversation")!.kiroSessionId
    const cleared = (await h.client.executeCommand(previous, "clear")).data!.sessionId as string
    const question = { role: "user", content: [{ type: "text", text: "NEW FIRST" }] }
    const second = new KiroACPLanguageModel("model", config)
    const result = await second.doStream({ tools, headers, prompt: (full ? [...old, question] : [question]) as any })
    for await (const part of result.stream) expect(part.type).not.toBe("error")
    expect(result.request?.body).not.toContain("OLD HISTORY")
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt").at(-1).params.sessionId).toBe(cleared)
    h.processes[0]!.notify("session/update", { sessionId: cleared, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
    const history: any[] = [...old, question, { role: "assistant", content: [{ type: "text", text: "NEW MEMORY" }] }, { role: "user", content: [{ type: "text", text: "NEW SECOND" }] }]
    const recovered = await second.doStream({ tools, headers, prompt: history })
    for await (const part of recovered.stream) expect(part.type).not.toBe("error")
    expect(recovered.request?.body).toContain("NEW MEMORY")
    expect(recovered.request?.body).toContain("NEW SECOND")
    expect(recovered.request?.body).not.toContain("OLD HISTORY")
    expect(recovered.request?.body).not.toContain("OLD ANSWER")
    expect(JSON.stringify(history)).toContain("OLD HISTORY")
  } finally { await h.dispose() }
})

test("provider state follows client-level clear and a fresh client loads the empty replacement", async () => {
  const h = v3Harness(), provider = createKiroAcp({ cwd: h.cwd, engine: "v3", agent: "code", stall: { afterMs: 0 } })
  let clone: ReturnType<typeof h.client.clone> | undefined
  try {
    for await (const _ of (await provider("model").doStream({ tools, headers, prompt: [old[0]] })).stream) {}
    const previous = loadPersistedSession(h.cwd, "conversation")!.kiroSessionId
    const cleared = (await provider.getClient().executeCommand(previous, "clear")).data!.sessionId as string
    await provider.shutdown()
    clone = new ACPClient(provider.getClient().getOptions())
    const next = new KiroACPLanguageModel("model", { client: clone, sessionId: previous, stall: { afterMs: 0 } })
    const result = await next.doStream({ tools, headers, prompt: [...old, { role: "user", content: [{ type: "text", text: "NEW QUESTION" }] }] })
    for await (const part of result.stream) expect(part.type).not.toBe("error")
    expect(h.processes.at(-1)!.messages.find(m => m.method === "session/load").params.sessionId).toBe(cleared)
    expect(result.request?.body).toContain("NEW QUESTION")
    expect(result.request?.body).not.toContain("OLD HISTORY")
  } finally { await clone?.stop(); await provider.shutdown(); await h.dispose() }
})

test("closing a model's running prompt returns session-closed without automatic replay", async () => {
  const h = v3Harness()
  let id = ""
  h.handle(m => { if (m.method !== "session/prompt") return; id = m.params.sessionId; return true })
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    const result = await model.doStream({ tools, headers, prompt: [old[0]] })
    await h.client.closeSession(id)
    const parts: any[] = []
    for await (const part of result.stream) parts.push(part)
    expect(parts.map(part => part.type)).toEqual(["error"])
    expect(parts[0].error.data.reason).toBe("session-closed")
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toHaveLength(1)
  } finally { await h.dispose() }
})

test("v2 interception ignores a v3 clear marker and preserves its own tracked prefix", async () => {
  const h = v3Harness({ engine: "v2", agent: undefined }), prompt = [old[0]], hashes = hashPromptMessages(prompt)
  const affinityPrompts = new Map([["conversation", hashes]])
  const model = new KiroACPLanguageModel("model", { client: h.client, affinityPrompts })
  persistSession(h.cwd, "v3-cleared", "conversation", "inline", "v3")
  const path = getSessionFilePath(h.cwd, "conversation"), data = JSON.parse(fs.readFileSync(path, "utf8"))
  fs.writeFileSync(path, JSON.stringify({ ...data, cleared: true }))
  const read = spyOn(fs, "readFileSync")
  try {
    Reflect.get(model, "interceptOptions").call(model, { tools, headers, prompt })
    expect(read.mock.calls.some(call => String(call[0]) === path)).toBe(false)
    expect(affinityPrompts.get("conversation")).toEqual(hashes)
  } finally { read.mockRestore(); await h.dispose() }
})

test("clear discards an invalidated waiting turn even when its native retirement is still in flight", async () => {
  const h = await lostTurnFixture()
  let confirm = () => {}, clearing: ReturnType<typeof h.client.executeCommand> | undefined
  h.handle((m, p) => {
    if (m.method === "session/close" && m.params.sessionId === h.previous) { confirm = () => p.reply(m.id, {}); return true }
  })
  try {
    h.processes[0]!.notify("session/update", { sessionId: h.previous, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
    await h.held()
    clearing = h.client.executeCommand(h.previous, "clear")
    await new Promise<void>(resolve => setImmediate(resolve))
    confirm()
    const replacement = (await deadline(clearing)).data!.sessionId as string
    const before = h.processes[0]!.messages.filter(m => m.method === "session/prompt").length
    for await (const part of (await h.model.doStream({ tools: h.tools, headers: h.headers, prompt: h.history })).stream) expect(part.type).not.toBe("tool-call")
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toHaveLength(before)
    expect(loadPersistedSession(h.cwd, "lost-conversation")?.kiroSessionId).toBe(replacement)
    h.history.push({ role: "user", content: [{ type: "text", text: "AFTER CLEAR" }] })
    const result = await h.model.doStream({ tools: h.tools, headers: h.headers, prompt: h.history })
    for await (const part of result.stream) expect(part.type).not.toBe("error")
    expect(result.request?.body).toContain("AFTER CLEAR")
    expect(result.request?.body).not.toContain("HOST_RESULT")
    expect(result.request?.body).not.toContain("zebra42")
  } finally { confirm(); await clearing?.catch(() => {}); await h.dispose() }
})

test("repeated clear follows replacement aliases and an explicit reset still creates a fresh empty-context session", async () => {
  const h = v3Harness()
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    for await (const _ of (await model.doStream({ tools, headers, prompt: [old[0]] })).stream) {}
    const previous = loadPersistedSession(h.cwd, "conversation")!.kiroSessionId
    const first = (await h.client.executeCommand(previous, "clear")).data!.sessionId as string
    const second = (await h.client.executeCommand(previous, "clear")).data!.sessionId as string
    expect(second).not.toBe(first)
    expect(h.client.getSessionReplacement(previous)).toBe(second)
    expect(loadPersistedSession(h.cwd, "conversation")?.kiroSessionId).toBe(second)
    const result = await model.doStream({ tools, headers: { ...headers, "x-session-reset": "true" }, prompt: [...old, { role: "user", content: [{ type: "text", text: "RESET QUERY" }] }] })
    for await (const part of result.stream) expect(part.type).not.toBe("error")
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt").at(-1).params.sessionId).not.toBe(second)
    expect(result.request?.body).toContain("RESET QUERY")
    expect(result.request?.body).not.toContain("OLD HISTORY")
  } finally { await h.dispose() }
})

test("clear still refuses bridge work after the native prompt has settled", async () => {
  const h = await lostTurnFixture()
  try {
    h.processes[0]!.reply(h.promptId, { stopReason: "end_turn" })
    await new Promise<void>(resolve => setImmediate(resolve))
    const before = h.processes[0]!.messages.length
    await expect(h.client.executeCommand(h.previous, "clear")).rejects.toMatchObject({ data: { reason: "session-busy" } })
    expect(h.processes[0]!.messages).toHaveLength(before)
    expect(h.client.getIPCServer()!.hasPendingCall("host-call")).toBe(true)
  } finally { await h.dispose() }
})

test("expired native mappings and fingerprints do not expire the user's clear intent", async () => {
  const h = v3Harness()
  let clone: ReturnType<typeof h.client.clone> | undefined
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    for await (const _ of (await model.doStream({ tools, headers, prompt: [old[0]] })).stream) {}
    const previous = loadPersistedSession(h.cwd, "conversation")!.kiroSessionId
    await h.client.executeCommand(previous, "clear")
    const path = getSessionFilePath(h.cwd, "conversation")
    for (const file of [path, path.replace(/\.json$/, ".prompt.json")]) {
      const data = JSON.parse(fs.readFileSync(file, "utf8"))
      fs.writeFileSync(file, JSON.stringify({ ...data, lastUsed: Date.now() - 25 * 60 * 60 * 1000 }))
    }
    await h.client.stop()
    clone = h.client.clone()
    const next = new KiroACPLanguageModel("model", { client: clone, stall: { afterMs: 0 } })
    const result = await next.doStream({ tools, headers, prompt: [...old, { role: "user", content: [{ type: "text", text: "NEW AFTER EXPIRY" }] }] })
    for await (const part of result.stream) expect(part.type).not.toBe("error")
    expect(result.request?.body).toContain("NEW AFTER EXPIRY")
    expect(result.request?.body).not.toContain("OLD HISTORY")
    expect(result.request?.body).not.toContain("OLD ANSWER")
  } finally { await clone?.stop(); await h.dispose() }
})

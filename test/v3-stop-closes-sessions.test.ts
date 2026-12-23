import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { loadPersistedSession, persistSession } from "../src/session-storage"
import { observeSessionRetirement, rememberSessionMapping, sessionMappingKeys } from "../src/v3-turn-recovery"
import { deadline } from "./v3-call-fixture"
import { v3Harness } from "./v3-fixtures"

const cleanups: Array<() => unknown> = []
const unhandled: unknown[] = [], onUnhandled = (error: unknown) => { unhandled.push(error) }
process.on("unhandledRejection", onUnhandled)
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  expect(unhandled.splice(0)).toEqual([])
})

const methods = (p: any) => p.messages.map((m: any) => m.method)
// The start-up check opens and closes the first session of a process.
const closes = (p: any) => p.messages.filter((m: any) => m.method === "session/close").slice(1).map((m: any) => m.params.sessionId)
const failure = (promise: Promise<unknown>) => promise.then(() => undefined, (error: Error) => error)
async function elapsed(run: () => Promise<unknown>) { const start = performance.now(); await run(); return performance.now() - start }

async function opened(count = 1, options: Parameters<typeof v3Harness>[0] = {}) {
  const h = v3Harness(options)
  cleanups.push(() => h.dispose())
  await h.client.start()
  const sessions: Array<{ id: string; path: string; serverName: string }> = []
  for (let i = 0; i < count; i++) {
    const path = h.client.createSessionToolsFilePath(`stop-${i}`)
    await Bun.write(path, JSON.stringify({ tools: [], cwd: h.cwd }))
    const { sessionId: id } = await h.client.createSessionWithToolsPath(path)
    sessions.push({ id, path, serverName: Reflect.get(h.client, "sessionMcpEntries").get(id)[0]?.name })
  }
  const p = h.processes[0]!
  let ended: string[] | undefined
  p.stdin.once("finish", () => { ended = methods(p) })
  return { h, p, sessions, ids: sessions.map(session => session.id), ended: () => ended }
}

const settled = (h: ReturnType<typeof v3Harness>) => expect(Reflect.get(h.client, "pending").size).toBe(0)

test("stopping closes every open session before the input ends", async () => {
  const f = await opened(3), before = methods(f.p).length
  await deadline(f.h.client.stop())
  expect(closes(f.p)).toEqual(f.ids)
  expect(f.ended()!.slice(before)).toEqual(["session/close", "session/close", "session/close"])
  settled(f.h)
})

test("closes are sent together and the input stays open until each is answered", async () => {
  const f = await opened(2), requests: any[] = []
  f.h.handle(m => { if (m.method !== "session/close") return; requests.push(m); return true })
  const stopping = f.h.client.stop()
  await Bun.sleep(20)
  expect(requests).toHaveLength(2)
  f.p.reply(requests[0].id, {})
  await Bun.sleep(20)
  expect(f.ended()).toBeUndefined()
  f.p.error(requests[1].id, -32000, "Busy")
  await deadline(stopping, 500)
  expect(f.ended()).toBeDefined()
  settled(f.h)
})

for (const same of [false, true]) test(`a stopped conversation keeps its mapping and the next process loads the same session, same client: ${same}`, async () => {
  const f = await opened(0), headers = { "x-session-affinity": "conversation" }
  const ask = async (client: typeof f.h.client) => {
    const model = new KiroACPLanguageModel("model", { client, stall: { afterMs: 0 } })
    const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "Hello" }] }]
    for await (const part of (await model.doStream({ prompt, headers })).stream) expect(part.type).not.toBe("error")
  }
  await ask(f.h.client)
  const saved = loadPersistedSession(f.h.cwd, "conversation")
  await f.h.client.stop()
  expect(closes(f.p)).toEqual([saved!.kiroSessionId])
  expect(loadPersistedSession(f.h.cwd, "conversation")).toEqual(saved)
  const next = same ? f.h.client : f.h.client.clone()
  cleanups.push(() => next.stop())
  await ask(next)
  const opening = f.h.processes[1]!.messages.filter(m => m.method === "session/load" || m.method === "session/prompt")
  expect(opening.map(m => [m.method, m.params.sessionId])).toEqual(["session/load", "session/prompt"].map(method => [method, saved!.kiroSessionId]))
})

test("the bridge exits and notifications a close causes retire nothing and reach no host callback", async () => {
  const onUpdate = mock(() => {}), onExtension = mock(() => {}), onSessionReplaced = mock(() => {}), onPermission = mock(() => ({ outcome: { outcome: "cancelled" as const } }))
  const onToolCallCancelled = mock((_callId: string) => {})
  const f = await opened(2, { onUpdate, onExtension, onSessionReplaced, onPermission, onToolCallCancelled }), retired = mock(() => {}), tools = mock(() => {})
  observeSessionRetirement(f.h.client, retired)
  f.h.client.addToolsReadyListener(tools)
  f.ids.forEach((id, i) => { persistSession(f.h.cwd, id, `key-${i}`, undefined, "v3"); rememberSessionMapping(f.h.client, id, `key-${i}`) })
  const saved = f.ids.map((_, i) => loadPersistedSession(f.h.cwd, `key-${i}`)), server = f.h.client.getIPCServer()!
  server.getLaneRouter().register(f.ids[0]!, () => {}, f.sessions[0]!.path, "turn")
  f.h.client.bindBridgeGeneration(f.ids[0]!, "turn")
  const post = (route: string, body: object) => fetch(`http://127.0.0.1:${server.getPort()}${route}`, {
    method: "POST", headers: { authorization: `Bearer ${server.getSecret()}` }, body: JSON.stringify(body)
  }).then(response => response.json() as Promise<any>)
  const waiting = post("/tool/pending", { callId: "call", toolName: "echo", laneId: f.sessions[0]!.path, laneGeneration: "turn" })
  while (!server.hasPendingCall("call")) await Bun.sleep(1)
  for (const spy of [onUpdate, onExtension, tools]) spy.mockClear()
  f.h.handle((m, p) => {
    if (m.method !== "session/close") return
    const { sessionId } = m.params, { path, serverName } = f.sessions.find(session => session.id === sessionId)!
    void post("/tool/cancel", { callId: "call", reason: "bridge-closed", laneId: path }).then(() => {
      p.notify("_kiro/mcp/status", { sessionId, servers: [{ name: serverName, status: "disconnected" }] })
      p.notify("_kiro/tools/didChange", { sessionId, tags: [] })
      p.notify("_kiro/sessions/changed", {})
      p.notify("session/update", { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
      p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 900, method: "session/request_permission", params: {
        sessionId, toolCall: { toolCallId: "foreign" }, options: [{ optionId: "allow_once", kind: "allow_once" }] } }) + "\n")
      p.reply(m.id, {})
    })
    return true
  })
  const sent = f.p.messages.length
  await deadline(f.h.client.stop())
  expect((await waiting).code).toBe("TOOL_CANCELLED")
  expect(f.ids.map((_, i) => loadPersistedSession(f.h.cwd, `key-${i}`))).toEqual(saved)
  expect(f.ids.map(id => sessionMappingKeys(f.h.client, id))).toEqual([["key-0"], ["key-1"]])
  expect(onToolCallCancelled.mock.calls).toEqual([["call"]])
  for (const spy of [retired, tools, onUpdate, onExtension, onSessionReplaced, onPermission]) expect(spy).not.toHaveBeenCalled()
  expect(f.p.messages.slice(sent).every(m => m.method === "session/close")).toBe(true)
  expect(closes(f.p)).toEqual(f.ids)
})

test("a close that is never answered delays the stop only up to its limit", async () => {
  const f = await opened(3)
  f.h.handle(m => m.method === "session/close")
  const time = await elapsed(() => f.h.client.stop())
  expect(time).toBeGreaterThan(900)
  expect(time).toBeLessThan(1500)
  settled(f.h)
})

test("the wait for a graceful exit starts only after the closes, when the input ends", async () => {
  const f = await opened(1), closed: boolean[] = [], ends: number[] = []
  f.p.stdin.removeAllListeners("finish")
  f.h.handle(m => m.method === "session/close")
  const timeout = globalThis.setTimeout
  const timers = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms: number, ...args: any[]) => {
    if (ms > 2_000) { ends.push(performance.now()); closed.push(f.p.stdin.writableEnded); queueMicrotask(() => { closed.push(f.p.stdin.writableEnded); f.p.exit(0) }) }
    return timeout(run, ms, ...args)
  }) as any)
  cleanups.push(() => timers.mockRestore())
  const start = performance.now()
  await f.h.client.stop()
  expect(closed).toEqual([false, true])
  expect(ends[0]! - start).toBeGreaterThan(900)
})

for (const engine of ["v2", "v3"] as const) test(`${engine} a process that ends itself ten seconds after its input closed gets no signal`, async () => {
  const warning = spyOn(console, "warn").mockImplementation(() => {})
  cleanups.push(() => warning.mockRestore())
  const f = await opened(1, { engine }), waits: Array<{ ms: number; run: () => void }> = []
  const kill = spyOn(f.p, "kill"), timeout = globalThis.setTimeout
  f.p.stdin.removeAllListeners("finish")
  const timers = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms: number, ...args: any[]) => {
    if (ms <= 2_000) return timeout(run, ms, ...args)
    waits.push({ ms, run })
    return timeout(() => {}, 0)
  }) as any)
  cleanups.push(() => timers.mockRestore())
  f.p.stdin.once("finish", () => setImmediate(() => {
    for (const wait of waits) if (wait.ms <= 10_050) wait.run()
    setImmediate(() => f.p.exit(1))
  }))
  await deadline(f.h.client.stop())
  expect(waits).toHaveLength(1)
  expect(kill).not.toHaveBeenCalled()
})

for (const kind of ["exits", "loses its input"]) test(`a process that ${kind} during the closes is not waited for`, async () => {
  const f = await opened(2)
  f.h.handle((m, p) => {
    if (m.method !== "session/close") return
    if (kind === "exits") p.exit(1); else p.stdin.destroy(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))
    if (kind !== "exits") setImmediate(() => p.exit(1))
    return true
  })
  expect(await elapsed(() => f.h.client.stop())).toBeLessThan(500)
  settled(f.h)
})

test("an exited process gets no closes and an idle one none either", async () => {
  const dead = await opened(1), sent = dead.p.messages.length
  dead.p.exit(1)
  expect(await elapsed(() => dead.h.client.stop())).toBeLessThan(200)
  expect(dead.p.messages).toHaveLength(sent)
  const idle = await opened(0), frames = idle.p.messages.length
  expect(await elapsed(() => idle.h.client.stop())).toBeLessThan(200)
  expect(idle.p.messages).toHaveLength(frames)
})

for (const answered of [true, false]) test(`an active prompt is cancelled, then closed, and settles as for a stopped process, answered: ${answered}`, async () => {
  const f = await opened(1), id = f.ids[0]!
  let prompt: any
  f.h.handle((m, p) => {
    if (m.method === "session/prompt") { prompt = m; return true }
    if (m.method === "session/cancel" && answered) p.reply(prompt.id, { stopReason: "cancelled" })
  })
  const running = failure(f.h.client.prompt({ sessionId: id, prompt: [], onUpdate() {} })), sent = f.p.messages.length
  const stopping = f.h.client.stop()
  await expect(f.h.client.prompt({ sessionId: id, prompt: [], onUpdate() {} })).rejects.toThrow("not running")
  expect(f.h.client.sessionUsable(id, "tool")).toBe(false)
  expect(f.h.client.sessionUsable(id, "approve")).toBe(false)
  await deadline(stopping)
  expect((await deadline(running))?.message).toBe("Process exited (code=0, signal=null) while waiting for session/prompt")
  expect(methods(f.p).slice(sent)).toEqual(["session/cancel", "session/close"])
})

test("closed sessions are not closed again and concurrent stops close once", async () => {
  const f = await opened(3)
  await f.h.client.closeSession(f.ids[0]!)
  f.p.notify("_kiro/mcp/status", { sessionId: f.ids[1], servers: "invalid" })
  await Bun.sleep(5)
  await deadline(Promise.all([f.h.client.stop(), f.h.client.stop()]))
  expect(closes(f.p).sort()).toEqual([...f.ids].sort())
})

test("a load under way during a stop keeps the saved mapping", async () => {
  const f = await opened(0)
  persistSession(f.h.cwd, "saved", "key", undefined, "v3")
  rememberSessionMapping(f.h.client, "saved", "key")
  const saved = loadPersistedSession(f.h.cwd, "key"), path = f.h.client.createSessionToolsFilePath("load")
  await Bun.write(path, JSON.stringify({ tools: [], cwd: f.h.cwd }))
  let load: any
  f.h.handle((m, p) => {
    if (m.method === "session/load") { load = m; return true }
    if (m.method !== "session/close") return
    p.reply(load.id, { sessionId: "saved", modes: { currentModeId: "vibe", availableModes: [] } })
  })
  const loading = failure(f.h.client.loadSession("saved", path))
  await deadline(f.h.client.stop())
  expect(await deadline(loading)).toBeInstanceOf(Error)
  expect(closes(f.p)).toEqual(["saved"])
  expect(loadPersistedSession(f.h.cwd, "key")).toEqual(saved)
})

test("a stop while a toolless session is closed to add its bridge keeps the saved mapping", async () => {
  const f = await opened(0), { sessionId } = await f.h.client.createSession()
  persistSession(f.h.cwd, sessionId, "key", undefined, "v3")
  rememberSessionMapping(f.h.client, sessionId, "key")
  const saved = loadPersistedSession(f.h.cwd, "key"), path = f.h.client.createSessionToolsFilePath("bridge")
  await Bun.write(path, JSON.stringify({ tools: [], cwd: f.h.cwd }))
  let held = false
  f.h.handle(m => { if (m.method !== "session/close" || held) return; held = true; return true })
  const loading = failure(f.h.client.loadSession(sessionId, path))
  await deadline(f.h.client.stop())
  expect(await deadline(loading)).toBeInstanceOf(Error)
  expect(loadPersistedSession(f.h.cwd, "key")).toEqual(saved)
  await f.h.client.start()
  expect((await f.h.client.loadSession(sessionId)).sessionId).toBe(sessionId)
})

test("a start requested during the closes waits for the whole teardown", async () => {
  const f = await opened(1)
  let close: any
  f.h.handle(m => { if (m.method !== "session/close" || close) return; close = m; return true })
  const stopping = f.h.client.stop(), starting = f.h.client.start()
  await Bun.sleep(20)
  expect(f.h.processes).toHaveLength(1)
  f.p.reply(close.id, {})
  await deadline(Promise.all([stopping, starting]))
  expect(f.h.processes).toHaveLength(2)
  const { sessionId } = await f.h.client.createSession()
  expect(await deadline(f.h.client.prompt({ sessionId, prompt: [], onUpdate() {} }))).toEqual({ stopReason: "end_turn" })
})

test("v2 ends its input without closing sessions", async () => {
  const warning = spyOn(console, "warn").mockImplementation(() => {})
  cleanups.push(() => warning.mockRestore())
  const f = await opened(2, { engine: "v2" }), sent = f.p.messages.length
  await deadline(f.h.client.stop())
  expect(f.p.messages).toHaveLength(sent)
})

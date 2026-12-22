import { expect, spyOn, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

for (const failure of ["mode", "close", "bridge", "turn", "call", "server"]) test(`the single readable boundary refuses queued host-tool parts after ${failure}`, async () => {
  const h = v3Harness()
  let reader: ReadableStreamDefaultReader<any> | undefined, restore = () => {}
  try {
    await h.client.start()
    const path = h.client.createSessionToolsFilePath("queued")
    writeFileSync(path, JSON.stringify({ tools: [], laneGeneration: "turn" }))
    const { sessionId } = await h.client.createSessionWithToolsPath(path)
    const server = Reflect.get(h.client, "sessionMcpEntries").get(sessionId)[0].name, ipc = h.client.getIPCServer()!
    const pending = spyOn(ipc, "hasPendingCall").mockReturnValue(true)
    const cancel = spyOn(ipc, "cancelToolCall").mockReturnValue(true)
    restore = () => { pending.mockRestore(); cancel.mockRestore() }
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    Reflect.get(model, "sessionToolsFiles").set(sessionId, { filePath: path, generation: "turn" })
    let flushed!: () => void
    const flushing = new Promise<void>(resolve => { flushed = resolve })
    const stream = Reflect.get(model, "createPromptStream").call(model, { sessionId, promptAbort: new AbortController(), initialOutputCharCount: 0,
      streamSegment: 0, options: { prompt: [] }, savePendingTurn() { flushed() } })
    reader = stream.readable.getReader()
    stream.onUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "queued text" } })
    expect((await reader!.read()).value?.type).toBe("stream-start")
    stream.onToolCall({ callId: "queued", toolName: "echo", args: { secret: "not-exposed" }, laneId: path, laneGeneration: "turn" })
    stream.onUpdate({ sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 1 } } })
    await flushing
    if (failure === "mode") h.processes[0]!.notify("session/update", { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
    else if (failure === "close") await h.client.closeSession(sessionId)
    else if (failure === "bridge") h.processes[0]!.notify("_kiro/mcp/status", { sessionId, servers: [{ name: server, status: "failed" }] })
    else if (failure === "call") pending.mockReturnValue(false)
    else if (failure === "server") { await h.client.stop(); await h.client.start() }
    else {
      Reflect.get(model, "promptAborts").set(sessionId, new AbortController())
      Reflect.get(model, "sessionToolsFiles").set(sessionId, { filePath: path, generation: "next" })
    }
    const parts: any[] = []
    for (;;) { const chunk = await reader!.read(); if (chunk.done) break; parts.push(chunk.value) }
    expect(parts.filter(part => part.type === "tool-call" || part.type.startsWith("tool-input"))).toEqual([])
    expect(JSON.stringify(parts)).not.toContain("not-exposed")
    expect(cancel.mock.calls.some(([id]) => id === "queued")).toBe(failure !== "call")
    expect(ipc.hasRetiredCall("queued")).toBe(failure !== "call")
  } finally { await reader?.cancel().catch(() => {}); restore(); await h.dispose() }
})

for (const stage of ["load", "readiness"]) test(`IPC admission refuses pending work during ${stage} without routing or file repair`, async () => {
  const h = v3Harness()
  let release = () => {}, announce!: () => void
  const entered = new Promise<void>(resolve => { announce = resolve })
  let loading: ReturnType<typeof h.client.loadSession> | undefined
  h.handle((m, p) => {
    if (m.method !== "session/load") return
    const mode = m.params._meta.kiro.modeId
    const reply = () => p.reply(m.id, { sessionId: "saved", modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }, ...v3ConfigOptions()] })
    const tags = () => p.notify("_kiro/tools/didChange", { sessionId: "saved", tags: [{ tag: `@${m.params.mcpServers[0].name}/echo`, source: "mcp" }] })
    if (stage === "readiness") reply()
    release = () => { tags(); if (stage === "load") reply() }
    announce(); return true
  })
  try {
    await h.client.start()
    const path = h.client.createSessionToolsFilePath("early"), ipc = h.client.getIPCServer()!
    writeFileSync(path, JSON.stringify({ tools: [{ name: "echo" }], laneGeneration: "turn", refreshOnCall: true }))
    loading = h.client.loadSession("saved", path)
    await entered
    const response = await fetch(`http://127.0.0.1:${ipc.getPort()}/tool/pending`, {
      method: "POST",
      headers: { authorization: `Bearer ${ipc.getSecret()}` },
      body: JSON.stringify({ callId: "early", toolName: "echo", laneId: path, laneGeneration: "turn" })
    })
    expect(await response.json()).toEqual({ status: "error", code: "TOOL_CANCELLED", error: "Tool execution was cancelled" })
    release(); await loading
    let deliveries = 0
    h.client.bindBridgeGeneration("saved", "turn")
    ipc.getLaneRouter().register("saved", () => { deliveries++ }, path, "turn")
    expect(deliveries).toBe(0)
    expect(ipc.hasRetiredCall("early")).toBe(true)
    expect(ipc.getPendingCount()).toBe(0)
  } finally { release(); await loading?.catch(() => {}); await h.dispose() }
})

test("invalidation between buffering and flush is refused at delivery, not by a third admission gate", async () => {
  const h = v3Harness()
  let restore = () => {}
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession(), ipc = h.client.getIPCServer()!
    const pending = spyOn(ipc, "hasPendingCall").mockReturnValue(true), cancel = spyOn(ipc, "cancelToolCall").mockReturnValue(true)
    restore = () => { pending.mockRestore(); cancel.mockRestore() }
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } }), saved: unknown[] = []
    const stream = Reflect.get(model, "createPromptStream").call(model, { sessionId, promptAbort: new AbortController(), initialOutputCharCount: 0,
      streamSegment: 0, options: { prompt: [] }, savePendingTurn(state: unknown) { saved.push(state) } })
    const parts: any[] = [], reading = (async () => { for await (const part of stream.readable) parts.push(part) })()
    stream.onToolCall({ callId: "buffered", toolName: "echo", args: {} })
    stream.onUpdate({ sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 1 } } })
    h.processes[0]!.notify("session/update", { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
    stream.attachPromise(Promise.resolve({ stopReason: "end_turn" }))
    await reading
    expect(saved).toHaveLength(1)
    expect(parts.some(part => part.type === "tool-call" || part.type.startsWith("tool-input"))).toBe(false)
    expect(ipc.hasRetiredCall("buffered")).toBe(true)
    expect(cancel).toHaveBeenCalled()
  } finally { restore(); await h.dispose() }
})

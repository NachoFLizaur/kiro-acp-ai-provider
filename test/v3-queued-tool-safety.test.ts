import { expect, spyOn, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Harness } from "./v3-fixtures"

for (const failure of ["mode", "close", "bridge", "turn", "call", "server"]) test(`backpressured tool events recheck safety at delivery: ${failure}`, async () => {
  const h = v3Harness()
  let reader: ReadableStreamDefaultReader<any> | undefined
  let restore = () => {}
  try {
    await h.client.start()
    const path = h.client.createSessionToolsFilePath("queued")
    writeFileSync(path, JSON.stringify({ tools: [], laneGeneration: "turn" }))
    const { sessionId } = await h.client.createSessionWithToolsPath(path)
    const server = Reflect.get(h.client, "sessionMcpEntries").get(sessionId)[0].name
    const ipc = h.client.getIPCServer()!
    const pending = spyOn(ipc, "hasPendingCall").mockReturnValue(true)
    const cancel = spyOn(ipc, "cancelToolCall").mockReturnValue(true)
    restore = () => { pending.mockRestore(); cancel.mockRestore() }
    const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, stall: { afterMs: 0 } })
    Reflect.get(model, "sessionToolsFiles").set(sessionId, { filePath: path, generation: "turn" })
    let markFlushed!: () => void
    const flushed = new Promise<void>(resolve => { markFlushed = resolve })
    const stream = Reflect.get(model, "createPromptStream").call(model, { sessionId, promptAbort: new AbortController(), initialOutputCharCount: 0,
      streamSegment: 0, options: { prompt: [] }, savePendingTurn() { markFlushed() } })
    reader = stream.readable.getReader()
    stream.onUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "queued text" } })
    expect((await reader!.read()).value?.type).toBe("stream-start")
    stream.onToolCall({ callId: "queued", toolName: "echo", args: {}, laneId: path, laneGeneration: "turn" })
    stream.onUpdate({ sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 1 } } })
    await flushed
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
    expect(parts.filter(part => part.type === "tool-call")).toHaveLength(0)
    expect(parts.filter(part => part.type.startsWith("tool-input"))).toHaveLength(0)
    expect(cancel.mock.calls.some(([id]) => id === "queued")).toBe(true)
  } finally { await reader?.cancel().catch(() => {}); restore(); await h.dispose() }
})

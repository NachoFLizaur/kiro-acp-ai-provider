import { spyOn } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { TurnRegistry } from "../src/turn-registry"
import { v3Harness, type FakeACPProcess } from "./v3-fixtures"

export const PNG = { type: "image-data", data: "aW1hZ2U=", mediaType: "image/png" }
export const tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]
export const user = (text: string): any => ({ role: "user", content: [{ type: "text", text }] })
export const calls = (...ids: string[]): any => ({
  role: "assistant", content: ids.map(toolCallId => ({ type: "tool-call", toolCallId, toolName: "echo", input: {} }))
})
export const results = (outputs: Record<string, any>): any => ({
  role: "tool",
  content: Object.entries(outputs).map(([toolCallId, output]) => ({ type: "tool-result", toolCallId, toolName: "echo", output }))
})

/** Hold real bridge requests for the first prompt; later prompts go to `next`. */
export async function heldCallsFixture(engine: "v2" | "v3", ids: string[], settings: { requests?: boolean } = {}) {
  const cancelled: string[] = [], turns = new TurnRegistry()
  const h = v3Harness({ engine, onToolCallCancelled: id => { cancelled.push(id) } })
  const model = new KiroACPLanguageModel("model", { client: h.client, turns, stall: { afterMs: 0 } })
  const headers: Record<string, string> = { "x-session-affinity": "conversation", "x-opencode-session-id": "host" }
  const responses = new Map<string, Promise<any>>(), prompts: any[] = []
  let sessionId = "", promptId = 0
  let next = (message: any, process: FakeACPProcess): void => process.reply(message.id, { stopReason: "end_turn" })
  let onCancel = (process: FakeACPProcess): void => process.reply(promptId, { stopReason: "cancelled" })
  const lane = () => Reflect.get(model, "sessionToolsFiles").get(sessionId)
  const body = (callId: string, at = lane()) => JSON.stringify({ callId, toolName: "echo", args: {}, laneId: at.filePath,
    ...(engine === "v3" ? { laneGeneration: at.generation } : {}) })
  const hold = (callId: string, at = lane()) => {
    const ipc = h.client.getIPCServer()!
    const response = fetch(`http://127.0.0.1:${ipc.getPort()}/tool/pending`, {
      method: "POST", headers: { authorization: `Bearer ${ipc.getSecret()}` }, body: body(callId, at)
    }).then(reply => reply.json(), error => ({ failed: String(error) }))
    responses.set(callId, response)
    return response
  }
  const announce = (ids: string[], process: FakeACPProcess) => {
    if (engine !== "v3") return
    const serverName = Reflect.get(h.client, "sessionMcpEntries").get(sessionId)[0].name
    for (const id of ids) process.notify("session/update", { sessionId, update: {
      sessionUpdate: "tool_call", toolCallId: `kiro-${id}`, toolName: "echo", rawInput: {}, _meta: { kiro: { serverName } }
    } })
    process.notify("session/update", { sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage" } } } })
  }
  h.handle((message, process) => {
    if (message.method === "session/cancel") { onCancel(process); return true }
    if (message.method !== "session/prompt") return
    prompts.push(message.params)
    sessionId = message.params.sessionId; promptId = message.id
    if (prompts.length > 1) { next(message, process); return true }
    announce(ids, process)
    if (settings.requests !== false) for (const id of ids) void hold(id)
    return true
  })
  await h.client.start()
  const ready = engine === "v2" ? spyOn(h.client, "waitForSessionTools").mockResolvedValue(true) : undefined
  const send = async (prompt: any[], options: { abortSignal?: AbortSignal; headers?: Record<string, string> } = {}) => {
    const result = await model.doStream({ tools, prompt, ...options, headers: { ...headers, ...options.headers } })
    const parts: any[] = []
    for await (const part of result.stream) parts.push(part)
    return { parts, body: String((result.request as any)?.body ?? "") }
  }
  return { ...h, model, turns, cancelled, prompts, responses, send, hold, announce, lane, body,
    settle: (stopReason = "end_turn") => h.processes[0]!.reply(promptId, { stopReason }),
    next(fn: typeof next) { next = fn },
    onCancel(fn: typeof onCancel) { onCancel = fn },
    async dispose() { ready?.mockRestore(); await h.dispose(); await Promise.all(responses.values()) },
  }
}

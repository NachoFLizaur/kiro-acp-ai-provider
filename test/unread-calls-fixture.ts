import { spyOn } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { TurnRegistry } from "../src/turn-registry"
import { v3Harness, type FakeACPProcess } from "./v3-fixtures"

export const engines = ["v2", "v3"] as const
export const tick = () => new Promise<void>(resolve => setImmediate(resolve))

export async function until(predicate: () => boolean, ms = 3000) {
  const end = Date.now() + ms
  while (!predicate() && Date.now() < end) await Bun.sleep(2)
  if (!predicate()) throw new Error("Condition was not reached")
}

/** Holds real bridge calls in a closed tool segment that the host has not read yet. */
export async function unreadCalls(engine: "v2" | "v3", ids = ["first", "second"], headers: Record<string, string> = {}, lostPrompts = 0) {
  const cancelled: string[] = [], turns = new TurnRegistry()
  const h = v3Harness({ engine, onToolCallCancelled: id => cancelled.push(id) })
  await h.client.start()
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  const model = new KiroACPLanguageModel("model", { client: h.client, turns, stall: { afterMs: 0 } })
  const held = new Map<string, Promise<any>>(), prompts: Array<{ id: number; sessionId: string; process: FakeACPProcess; text: string }> = []
  const post = (sessionId: string, callId: string, args: Record<string, unknown> = { value: callId }) => {
    const lane = Reflect.get(model, "sessionToolsFiles").get(sessionId), server = h.client.getIPCServer()!
    held.set(callId, fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.getSecret()}` },
      body: JSON.stringify({ callId, toolName: "echo", args, laneId: lane.filePath, ...(lane.generation ? { laneGeneration: lane.generation } : {}) })
    }).then(response => response.json()).catch(error => ({ error })))
  }
  const update = (value: unknown, prompt = prompts.at(-1)!) =>
    prompt.process.notify("session/update", { sessionId: prompt.sessionId, update: value })
  const say = (text: string, prompt?: (typeof prompts)[number]) =>
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }, prompt)
  const boundary = () => update({ sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 1 } } })
  h.handle((message, process) => {
    if (message.method === "session/cancel") {
      const prompt = prompts.findLast(prompt => prompt.sessionId === message.params.sessionId)
      if (prompt) process.reply(prompt.id, { stopReason: "cancelled" })
      return true
    }
    if (message.method !== "session/prompt") return
    if (lostPrompts-- > 0) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "Session lost", data: { errorType: "SessionNotFoundError" } } }) + "\n")
      return true
    }
    prompts.push({ id: message.id, sessionId: message.params.sessionId, process, text: message.params.prompt[0]?.text ?? "" })
    if (prompts.length === 1) for (const id of ids) post(message.params.sessionId, id)
    else {
      say("answered")
      process.reply(message.id, { stopReason: "end_turn" })
    }
    return true
  })
  const tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]
  const history: any[] = [{ role: "user", content: [{ type: "text", text: "query" }] }]
  const request = (extra: Record<string, unknown> = {}) =>
    model.doStream({ tools, prompt: history, headers: { "x-opencode-session-id": "host", ...headers }, ...extra })
  const pendingTurns = Reflect.get(model, "pendingTurns") as Map<string, any>
  return {
    ...h, model, turns, held, prompts, history, cancelled, request, post, update, say, boundary, pendingTurns,
    server: () => h.client.getIPCServer()!,
    /** Resolves once every call is queued behind the unread stream. */
    async queued() {
      await until(() => ids.every(id => h.client.getIPCServer()!.hasPendingCall(id)))
      await tick()
      if (engine === "v3") boundary()
      await until(() => pendingTurns.size === 1)
      await tick()
    },
    answer(ids: string[]) {
      history.push(
        { role: "assistant", content: ids.map(id => ({ type: "tool-call", toolCallId: id, toolName: "echo", input: { value: id } })) },
        { role: "tool", content: ids.map(id => ({ type: "tool-result", toolCallId: id, toolName: "echo", output: { type: "text", value: `${id} result` } })) }
      )
    },
    async dispose() { ready.mockRestore(); await h.dispose(); await Promise.allSettled(held.values()) },
  }
}

export async function readAll(stream: ReadableStream<any>, ms = 1500): Promise<{ parts: any[]; ended: boolean }> {
  const parts: any[] = [], reader = stream.getReader(), end = Date.now() + ms
  for (;;) {
    let timer!: ReturnType<typeof setTimeout>
    const late = new Promise<"late">(resolve => { timer = setTimeout(() => resolve("late"), Math.max(0, end - Date.now())) })
    const item = await Promise.race([reader.read(), late])
    clearTimeout(timer)
    if (item === "late") return { parts, ended: false }
    if (item.done) return { parts, ended: true }
    parts.push(item.value)
  }
}

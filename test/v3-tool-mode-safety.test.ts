import { afterEach, expect, spyOn } from "bun:test"
import { virtualTest as test } from "./v3-virtual-time"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Harness } from "./v3-fixtures"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

test("mode errors cancel buffered and newly arriving host calls before delivery", async () => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  await h.client.start()
  const { sessionId } = await h.client.createSession()
  const ipc = h.client.getIPCServer()!
  const pending = spyOn(ipc, "hasPendingCall").mockReturnValue(true)
  const cancel = spyOn(ipc, "cancelToolCall").mockReturnValue(true)
  cleanups.push(() => { pending.mockRestore(); cancel.mockRestore() })
  const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, stall: { afterMs: 0 } })
  const stream = Reflect.get(model, "createPromptStream").call(model, { sessionId, promptAbort: new AbortController(), initialOutputCharCount: 0,
    streamSegment: 0, options: { prompt: [] }, savePendingTurn() {} })
  const parts: any[] = []
  const reading = (async () => { for await (const part of stream.readable) parts.push(part) })()
  stream.onToolCall({ callId: "buffered", toolName: "echo", args: {} })
  h.processes[0]!.notify("session/update", { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
  stream.onToolCall({ callId: "late", toolName: "echo", args: {} })
  let timer: ReturnType<typeof setTimeout> | undefined
  cleanups.push(() => clearTimeout(timer))
  stream.attachPromise(new Promise(resolve => { timer = setTimeout(() => resolve({ stopReason: "cancelled" }), 1600) }))
  await reading
  expect(parts.filter(part => part.type === "tool-call")).toHaveLength(0)
  expect(cancel.mock.calls.map(([id]) => id).sort()).toEqual(["buffered", "late"])
})

test("a continuation replays without returning results to a failed session", async () => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  await h.client.start()
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  const ipc = h.client.getIPCServer()!
  const pending = spyOn(ipc, "hasPendingCall").mockReturnValue(true)
  const resolve = spyOn(ipc, "resolveToolResult").mockReturnValue(true)
  cleanups.push(() => { ready.mockRestore(); pending.mockRestore(); resolve.mockRestore() })
  let sessionId = ""
  let prompts = 0
  h.handle((m, p) => {
    if (m.method !== "session/prompt" || ++prompts > 1) return
    sessionId = m.params.sessionId
    h.client.getLaneRouter()!.route({ callId: "call", toolName: "echo", args: {} })
    p.notify("session/update", { sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 1 } } } })
    return true
  })
  const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, stall: { afterMs: 0 } })
  const prompt: any[] = [{ role: "user", content: [{ type: "text", text: "echo" }] }]
  const options = { headers: { "x-session-affinity": "unsafe-continuation" }, tools: [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }] }
  for await (const _part of (await model.doStream({ ...options, prompt })).stream) {}
  prompt.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: "call", toolName: "echo", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "call", toolName: "echo", output: { type: "text", value: "done" } }] })
  const previous = sessionId
  h.processes[0]!.notify("session/update", { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
  const result = await model.doStream({ ...options, prompt }).catch(error => error)
  if (result?.stream) for await (const part of result.stream) expect(part.type).not.toBe("error")
  expect(resolve).not.toHaveBeenCalled()
  expect(result).not.toBeInstanceOf(Error)
  const requests = h.processes[0]!.messages.filter(m => m.method === "session/prompt")
  expect(requests).toHaveLength(2)
  expect(requests.at(-1).params.sessionId).not.toBe(previous)
})

import { expect, spyOn, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Harness } from "./v3-fixtures"

test("a mode change between admission and the queued flush cancels the buffered call", async () => {
  const h = v3Harness()
  let pending: ReturnType<typeof spyOn> | undefined
  let cancel: ReturnType<typeof spyOn> | undefined
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    const ipc = h.client.getIPCServer()!
    pending = spyOn(ipc, "hasPendingCall").mockReturnValue(true)
    cancel = spyOn(ipc, "cancelToolCall").mockReturnValue(true)
    const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, stall: { afterMs: 0 } })
    const saved: unknown[] = []
    const stream = Reflect.get(model, "createPromptStream").call(model, { sessionId, promptAbort: new AbortController(), initialOutputCharCount: 0,
      streamSegment: 0, options: { prompt: [] }, savePendingTurn(state: unknown) { saved.push(state) } })
    const parts: any[] = []
    const reading = (async () => { for await (const part of stream.readable) parts.push(part) })()
    stream.onToolCall({ callId: "buffered-only", toolName: "echo", args: {} })
    stream.onUpdate({ sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 1 } } })
    h.processes[0]!.notify("session/update", { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
    stream.attachPromise(Promise.resolve({ stopReason: "end_turn" }))
    await reading
    expect(saved).toHaveLength(0)
    expect(parts.filter(part => part.type === "tool-call")).toHaveLength(0)
    expect(cancel.mock.calls.map(([id]) => id)).toEqual(["buffered-only"])
    expect(parts.some(part => part.type === "finish")).toBe(true)
  } finally { pending?.mockRestore(); cancel?.mockRestore(); await h.dispose() }
})

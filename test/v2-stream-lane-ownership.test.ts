import { expect, spyOn, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { failureFixture } from "./failure-fixtures"

test("a completed v2 stream cannot unregister its replacement handler", async () => {
  const h = failureFixture()
  let pending: ReturnType<typeof spyOn> | undefined
  try {
    await h.client.start()
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    const stream = (segment: number) => Reflect.get(model, "createPromptStream").call(model, {
      sessionId: "session", promptAbort: new AbortController(), initialOutputCharCount: 0, streamSegment: segment,
      options: { prompt: [] }, savePendingTurn() {},
    })
    const old = stream(0), current = stream(1), router = h.client.getLaneRouter()!
    router.register("session", old.onToolCall)
    router.updateHandler("session", current.onToolCall)
    old.attachPromise(Promise.resolve({ stopReason: "end_turn" }))
    for await (const _ of old.readable) {}
    expect(router.getLaneCount()).toBe(1)
    pending = spyOn(h.client.getIPCServer()!, "hasPendingCall").mockReturnValue(true)
    router.route({ callId: "current-call", toolName: "echo", args: { value: "new" } })
    const parts: any[] = []
    for await (const part of current.readable) parts.push(part)
    expect(parts.find(part => part.type === "tool-call")).toMatchObject({ toolCallId: "current-call", toolName: "echo" })
  } finally { pending?.mockRestore(); await h.dispose() }
})

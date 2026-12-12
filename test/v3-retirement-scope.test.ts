import { expect, mock, spyOn, test } from "bun:test"
import { ACPClient } from "../src/acp-client"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { TurnRegistry } from "../src/turn-registry"
import { v3Harness } from "./v3-fixtures"

test("model retirement passes the captured generation even after a newer lane is registered", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const turns = new TurnRegistry(), abort = new AbortController()
    const model = new KiroACPLanguageModel("model", { client: h.client, turns, stall: { afterMs: 0 } })
    const files = Reflect.get(model, "sessionToolsFiles") as Map<string, unknown>
    files.set("session", { filePath: "bridge", generation: "old" })
    const stream = Reflect.get(model, "createPromptStream").call(model, { sessionId: "session", promptAbort: abort, initialOutputCharCount: 0, streamSegment: 0,
      options: { headers: { "x-opencode-session-id": "old-host" }, prompt: [] }, savePendingTurn() {} })
    const collected = (async () => { for await (const _part of stream.readable) {} })()
    const pending = spyOn(h.client.getIPCServer()!, "hasPendingCall").mockReturnValue(true)
    stream.onToolCall({ callId: "old-call", toolName: "echo", args: {} })
    pending.mockRestore()
    const next = mock(() => {})
    files.set("session", { filePath: "bridge", generation: "new" })
    Reflect.get(model, "promptAborts").set("session", new AbortController())
    h.client.getLaneRouter()!.register("session", next, "bridge", "new")
    expect(turns.cancel({ sessionId: "old-host" })).toBe(true)
    h.client.getLaneRouter()!.route({ callId: "new-call", toolName: "echo", args: {}, laneId: "bridge", laneGeneration: "new" })
    expect(next).toHaveBeenCalledTimes(1)
    expect(h.client.getIPCServer()!.hasRetiredCall("old-call")).toBe(true)
    await collected
  } finally { await h.dispose() }
})

for (const engine of ["v2", "v3"] as const) test(`pre-aborted stream attachment is scoped to ${engine}`, async () => {
  const client = new ACPClient({ cwd: process.cwd(), agent: "code", engine })
  const model = new KiroACPLanguageModel("model", { client, stall: { afterMs: 0 } })
  const request = new AbortController(), turn = new AbortController(); request.abort()
  const stream = Reflect.get(model, "createPromptStream").call(model, { sessionId: "session", promptAbort: turn, initialOutputCharCount: 0, streamSegment: 0,
    options: { prompt: [], abortSignal: request.signal }, savePendingTurn() {} })
  expect(turn.signal.aborted).toBe(engine === "v3")
  const reading = (async () => { for await (const _part of stream.readable) {} })()
  Reflect.get(model, "retireTurn").call(model, "session", turn)
  await reading
})

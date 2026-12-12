import { expect, mock, spyOn, test } from "bun:test"
import { existsSync, writeFileSync } from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { TurnRegistry } from "../src/turn-registry"
import { failureFixture } from "./failure-fixtures"

test("retiring an older v2 turn preserves the newer turn's tools and lane", async () => {
  const h = failureFixture()
  try {
    await h.client.start()
    const turns = new TurnRegistry(), old = new AbortController(), current = new AbortController()
    const model = new KiroACPLanguageModel("model", { client: h.client, turns, stall: { afterMs: 0 } })
    const oldPath = h.client.createSessionToolsFilePath("old")
    const currentPath = h.client.createSessionToolsFilePath("current")
    writeFileSync(oldPath, "{}"); writeFileSync(currentPath, "{}")
    const files = Reflect.get(model, "sessionToolsFiles")
    files.set("session", { filePath: oldPath })
    const stream = Reflect.get(model, "createPromptStream").call(model, { sessionId: "session", promptAbort: old,
      initialOutputCharCount: 0, streamSegment: 0, options: { headers: { "x-opencode-session-id": "old-host" }, prompt: [] }, savePendingTurn() {} })
    const reading = (async () => { for await (const _part of stream.readable) {} })()
    const pending = spyOn(h.client.getIPCServer()!, "hasPendingCall").mockReturnValue(true)
    stream.onToolCall({ callId: "old-call", toolName: "echo", args: {} })
    pending.mockRestore()
    files.set("session", { filePath: currentPath })
    Reflect.get(model, "promptAborts").set("session", current)
    const handler = mock(() => {})
    h.client.getLaneRouter()!.register("session", handler, currentPath)
    expect(turns.cancel({ sessionId: "old-host" })).toBe(true)
    await reading
    expect(files.get("session")?.filePath).toBe(currentPath)
    expect(existsSync(currentPath)).toBe(true)
    expect(current.signal.aborted).toBe(false)
    expect(h.client.getIPCServer()!.hasRetiredCall("old-call")).toBe(true)
    h.client.getLaneRouter()!.route({ callId: "current-call", toolName: "echo", args: {}, laneId: currentPath })
    expect(handler).toHaveBeenCalledTimes(1)
  } finally { await h.dispose() }
})

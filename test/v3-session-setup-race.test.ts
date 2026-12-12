import { expect, mock, spyOn, test } from "bun:test"
import { readFileSync } from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { LaneRouter } from "../src/lane-router"
import { failureFixture } from "./v3-failure-fixtures"

async function drain(stream: ReadableStream<any>) { for await (const _part of stream) {} }

test("overlapping setup cannot replace the first turn's generation or lane", async () => {
  const h = failureFixture({ engine: "v3" })
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  const other = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  const options = { headers: { "x-session-affinity": "race" }, tools: [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }],
    prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "hello" }] }] }
  let release!: () => void
  let entered!: () => void
  const entering = new Promise<void>(resolve => { entered = resolve })
  let first: Awaited<ReturnType<typeof model.doStream>> | undefined
  let heldPrompt: any
  try {
    await drain((await model.doStream(options)).stream)
    h.handle((m, p) => { if (m.method !== "session/prompt") return; heldPrompt = { m, p }; return true })
    const pause = spyOn(model as any, "ensureModel").mockImplementation(async () => { entered(); await new Promise<void>(resolve => { release = resolve }) })
    const running = model.doStream(options)
    await entering
    const path = h.client.getSessionToolsFilePath("session-1")!
    const snapshot = readFileSync(path, "utf8")
    const second = other.doStream(options).then(result => result, error => error)
    await new Promise<void>(resolve => setImmediate(resolve))
    release()
    first = await running
    pause.mockRestore()
    const reading = drain(first.stream)
    const error = await second
    if (error?.stream) void drain(error.stream)
    expect(error).toMatchObject({ message: "Prompt already in progress", code: -1 })
    expect(readFileSync(path, "utf8")).toBe(snapshot)
    expect(h.client.getLaneRouter()!.getLaneCount()).toBe(1)
    heldPrompt.p.reply(heldPrompt.m.id, { stopReason: "end_turn" })
    await reading
  } finally {
    if (heldPrompt) heldPrompt.p.reply(heldPrompt.m.id, { stopReason: "end_turn" })
    ready.mockRestore()
    await h.dispose()
  }
})

test("unregistering an older handler preserves the current lane", () => {
  const router = new LaneRouter()
  const old = mock(() => {}), current = mock(() => {})
  router.register("session", old)
  router.updateHandler("session", current)
  Reflect.get(router, "unregister").call(router, "session", old)
  router.route({ callId: "call", toolName: "echo", args: {} })
  expect(current).toHaveBeenCalledTimes(1)
  router.clear()
})

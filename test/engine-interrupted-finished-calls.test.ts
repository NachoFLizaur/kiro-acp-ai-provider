import { expect } from "bun:test"
import { isolatedTests } from "./v3-contract-process"
import { engines, readAll, tick, unreadCalls, until } from "./unread-calls-fixture"

const test = isolatedTests(import.meta.url)

for (const engine of engines) test(`${engine} reports only the unfinished call of an interrupted turn as cancelled`, async () => {
  const h = await unreadCalls(engine, ["first"])
  try {
    const opened = h.request().then(result => readAll(result.stream, 4000))
    await until(() => h.prompts.length === 1)
    await h.queued()
    expect((await opened).parts.filter(part => part.type === "tool-call").map(part => part.toolCallId)).toEqual(["first"])
    h.answer(["first"])
    const resumed = readAll((await h.request()).stream, 4000)
    expect(await h.held.get("first")).toMatchObject({ status: "success", result: "first result" })
    h.post(h.prompts[0]!.sessionId, "second")
    await until(() => h.server().hasPendingCall("second"))
    await tick()
    if (engine === "v3") h.boundary()
    expect((await resumed).parts.filter(part => part.type === "tool-call").map(part => part.toolCallId)).toEqual(["second"])
    expect(h.turns.cancel({ sessionId: "host" })).toBe(true)
    expect(await h.held.get("second")).toMatchObject({ code: "TOOL_CANCELLED" })
    expect(h.cancelled).toEqual(["second"])
    expect(h.client.hasRetiredToolCall("first")).toBe(false)
    expect(h.client.hasRetiredToolCall("second")).toBe(true)
  } finally { await h.dispose() }
})

for (const engine of engines) test(`${engine} does not restart an interrupted turn whose results were already sent`, async () => {
  const h = await unreadCalls(engine, ["first"])
  try {
    const opened = h.request().then(result => readAll(result.stream, 4000))
    await until(() => h.prompts.length === 1)
    await h.queued()
    await opened
    h.answer(["first"])
    const resumed = readAll((await h.request()).stream, 4000)
    expect(await h.held.get("first")).toMatchObject({ status: "success" })
    expect(h.turns.cancel({ sessionId: "host" })).toBe(true)
    await resumed
    expect(h.cancelled).toEqual([])
    const repeated = await h.request()
    expect(repeated.request?.body).toBe("[late tool result]")
    await readAll(repeated.stream)
    expect(h.prompts).toHaveLength(1)
    h.history.push({ role: "user", content: [{ type: "text", text: "next question" }] })
    const next = await readAll((await h.request({ headers: { "x-opencode-session-id": "host", "x-session-reset": "true" } })).stream)
    expect(next.parts.some(part => part.type === "error")).toBe(false)
    expect(h.prompts).toHaveLength(2)
    expect(h.prompts[1]!.text).toContain("first result")
    expect(h.prompts[1]!.text).not.toContain("Tool execution was cancelled")
  } finally { await h.dispose() }
})

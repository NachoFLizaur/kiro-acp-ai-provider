import { expect, spyOn, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { failureFixture } from "./failure-fixtures"
import { deadline } from "./v3-call-fixture"

const tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]
const user = { role: "user" as const, content: [{ type: "text" as const, text: "query" }] }

async function waitUntil(ready: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !ready(); i++) await Bun.sleep(5)
  expect(ready()).toBe(true)
}

async function pausedCalls(ids: string[], callMs?: number) {
  const h = failureFixture(callMs ? { mcpTimeout: callMs / 60_000 } : {})
  let sessionId = "", promptId = 0
  h.handle(message => {
    if (message.method !== "session/prompt") return false
    sessionId = message.params.sessionId; promptId = message.id
    return true
  })
  await h.client.start()
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  const reader = (await model.doStream({ prompt: [user], tools })).stream.getReader()
  await waitUntil(() => sessionId !== "")
  const server = h.client.getIPCServer()!, turns = Reflect.get(model, "pendingTurns")
  const router = server.getLaneRouter(), route = router.route.bind(router), arrived = new Map<string, () => void>()
  // Requests can arrive in any order, so all of them are routed together in the wanted one.
  const routes = spyOn(router, "route").mockImplementation(call => {
    arrived.set(call.callId, () => route(call))
    if (arrived.size === ids.length) for (const id of ids) arrived.get(id)!()
  })
  const responses = new Map(ids.map(id => [id, fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, {
    method: "POST",
    headers: { authorization: `Bearer ${server.getSecret()}` },
    body: JSON.stringify({
      callId: id, toolName: "echo", args: { text: id }, laneId: Reflect.get(model, "sessionToolsFiles").get(sessionId).filePath
    })
  }).then(response => response.json() as Promise<any>)]))
  // The turn is saved when the calls are flushed; nothing has been read at that point.
  await waitUntil(() => turns.get(sessionId)?.pendingToolCalls.size === ids.length)
  routes.mockRestore()
  return { h, model, reader, server, responses, turn: turns.get(sessionId),
    settle: () => h.processes[0].reply(promptId, { stopReason: "end_turn" }),
    async rest() {
      const parts: any[] = []
      for (;;) {
        const next = await deadline(reader.read(), 2000)
        if (next.done) return parts
        parts.push(next.value)
      }
    },
    async dispose() { await reader.cancel().catch(() => {}); ready.mockRestore(); await h.dispose(); await Promise.allSettled(responses.values()) },
  }
}

const toolParts = (parts: any[], id: string) => parts.filter(part => part.toolCallId === id || part.id === id)

for (const [position, withdrawn, kept] of [["first", "a", "b"], ["later", "b", "a"]] as const) {
  test(`a ${position} v2 call withdrawn while the reader waits is not delivered and the turn resumes`, async () => {
    const f = await pausedCalls(["a", "b"])
    try {
      f.server.cancelToolCall(withdrawn)
      const parts = await f.rest()
      expect(toolParts(parts, withdrawn)).toEqual([])
      expect(parts.find(part => part.type === "tool-call")).toMatchObject({ toolCallId: kept, input: JSON.stringify({ text: kept }) })
      expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls" } })
      expect([...f.turn.pendingToolCalls.keys()]).toEqual([kept])

      const resumed = await f.model.doStream({ tools, prompt: [user,
        { role: "assistant", content: [{ type: "tool-call", toolCallId: kept, toolName: "echo", input: { text: kept } }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: kept, toolName: "echo", output: { type: "text", value: "done" } }] },
      ] })
      expect(await f.responses.get(kept)!).toEqual({ status: "success", result: "done" })
      expect(await f.responses.get(withdrawn)!).toMatchObject({ code: "TOOL_CANCELLED" })
      f.settle()
      const finished: any[] = []
      for await (const part of resumed.stream) finished.push(part)
      expect(finished.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
      expect(f.h.processes[0].messages.filter((message: any) => message.method === "session/prompt")).toHaveLength(1)
    } finally { await f.dispose() }
  })
}

for (const reason of ["cancelled", "timed out"] as const) {
  test(`the only v2 call ${reason} while the reader waits ends the stream with an error`, async () => {
    const f = await pausedCalls(["only"], reason === "timed out" ? 600 : undefined)
    try {
      if (reason === "cancelled") f.server.cancelToolCall("only")
      else await waitUntil(() => !f.server.hasPendingCall("only"))
      const parts = await f.rest()
      expect(toolParts(parts, "only")).toEqual([])
      expect(parts.at(-2)).toMatchObject({ type: "error" })
      expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "error" } })
      expect(f.turn.pendingToolCalls.size).toBe(0)
      f.settle()
      await waitUntil(() => Reflect.get(f.model, "pendingTurns").size === 0)
    } finally { await f.dispose() }
  })
}

test("a v2 turn whose only call timed out and that settled before delivery is released", async () => {
  const f = await pausedCalls(["only"], 600)
  try {
    await waitUntil(() => !f.server.hasPendingCall("only"))
    f.settle()
    await waitUntil(() => f.turn.settled !== undefined)
    expect((await f.rest()).at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "error" } })
    expect(Reflect.get(f.model, "pendingTurns").size).toBe(0)
  } finally { await f.dispose() }
})

test("a v2 turn that Kiro ends with tool_use and no host call is no error", async () => {
  const h = failureFixture()
  h.handle((message, process) => {
    if (message.method !== "session/prompt") return false
    process.reply(message.id, { stopReason: "tool_use" })
    return true
  })
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } }), parts: any[] = []
    for await (const part of (await model.doStream({ prompt: [user] })).stream) parts.push(part)
    expect(parts.filter(part => part.type === "error")).toEqual([])
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls", raw: "tool_use" } })
  } finally { await h.dispose() }
})

test("a waiting v2 turn keeps the identity of its calls without their arguments", async () => {
  const f = await pausedCalls(["a", "b"])
  try {
    for (const call of f.turn.pendingToolCalls.values()) expect(call.args).toEqual({})
    const parts = await f.rest()
    expect(parts.filter(part => part.type === "tool-call").map(part => part.input)).toEqual(["a", "b"].map(text => JSON.stringify({ text })))
  } finally { await f.dispose() }
})

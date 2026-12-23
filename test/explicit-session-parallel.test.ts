import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { affinity, engines, sessionFixture, turn, user } from "./session-choice-fixture"

/** Hold the first prompt open on a host tool call; later prompts finish at once. */
function holdFirst(h: ReturnType<typeof sessionFixture>) {
  let held: Promise<Response> | undefined, first: any
  h.handle((m, p) => {
    if (m.method !== "session/prompt" || first) return
    first = m
    const { sessionId } = m.params, server = h.client.getIPCServer()!
    const binding = Reflect.get(h.client, "sessionMcpEntries").get(sessionId)[0]
    const path = binding.args[binding.args.indexOf("--tools") + 1], file = JSON.parse(readFileSync(path, "utf8"))
    p.notify("session/update", {
      sessionId,
      update: { sessionUpdate: "tool_call", toolCallId: "native", title: "echo", toolName: "echo", rawInput: {}, _meta: { kiro: { serverName: binding.name } } }
    })
    p.notify("session/update", { sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 1 } } } })
    held = fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.getSecret()}` },
      body: JSON.stringify({ callId: "call", toolName: "echo", args: {}, laneId: path, laneGeneration: file.laneGeneration })
    })
    return true
  })
  return {
    finish: () => h.processes.at(-1)!.reply(first.id, { stopReason: "end_turn" }),
    settle: async () => { await held?.catch(() => {}) },
  }
}

for (const engine of engines) for (const [name, headers, other] of [
  ["the same affinity", affinity("chat"), affinity("chat")],
  ["another affinity", affinity("chat"), affinity("other")],
  ["no affinity", undefined, undefined],
] as const) test(`${engine} gives a request beside an open explicit turn its own session, ${name}`, async () => {
  const h = sessionFixture(engine), held = holdFirst(h)
  try {
    const model = h.model({ sessionId: "explicit" })
    expect((await turn(model, { headers, prompt: [user("Q1")] })).error).toBeUndefined()
    const pending = Reflect.get(model, "pendingTurns")
    expect(pending.has("explicit")).toBe(true)
    expect((await turn(model, { headers: other, prompt: [user("Another question")] })).error).toBeUndefined()
    const [first, second] = h.prompts().map(m => m.params.sessionId)
    expect(first).toBe("explicit")
    expect(second).not.toBe("explicit")
    expect(pending.has("explicit")).toBe(true)
    if (engine === "v3") {
      await new Promise(resolve => setImmediate(resolve))
      expect(h.client.getResidentSession(second)).toBeUndefined()
    }
    const call: any = { role: "assistant", content: [{ type: "tool-call", toolCallId: "call", toolName: "echo", input: {} }] }
    const result: any = { role: "tool", content: [{ type: "tool-result", toolCallId: "call", toolName: "echo", output: { type: "text", value: "ok" } }] }
    const resumed = turn(model, { headers, prompt: [user("Q1"), call, result] })
    await new Promise(resolve => setTimeout(resolve, 20))
    held.finish()
    expect((await resumed).error).toBeUndefined()
    await turn(model, { headers, prompt: [user("Q1"), call, result, user("Q2")] })
    expect(h.prompts().at(-1).params.sessionId).toBe("explicit")
  } finally { await h.dispose(); await held.settle() }
})

test("a lost turn beside the explicit session is not replayed into it", async () => {
  const h = sessionFixture("v3"), held = holdFirst(h)
  try {
    const model = h.model({ sessionId: "explicit" })
    Reflect.get(model, "pendingTurns").set("explicit", { sessionId: "explicit", pendingToolCalls: new Map(), promptAbort: new AbortController() })
    expect((await turn(model, { prompt: [user("side question")] })).error).toBeUndefined()
    const side = h.prompts()[0].params.sessionId
    expect(side).not.toBe("explicit")
    Reflect.get(model, "pendingTurns").delete("explicit")
    h.processes[0]!.notify("session/update", { sessionId: side, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
    await new Promise(resolve => setTimeout(resolve, 5))
    const call: any = { role: "assistant", content: [{ type: "tool-call", toolCallId: "call", toolName: "echo", input: {} }] }
    const result: any = { role: "tool", content: [{ type: "tool-result", toolCallId: "call", toolName: "echo", output: { type: "text", value: "ok" } }] }
    expect((await turn(model, { prompt: [user("side question"), call, result] })).error).toBeUndefined()
    expect(h.prompts()).toHaveLength(2)
    expect(h.log()).not.toContain("prompt:explicit")
  } finally { await h.dispose(); await held.settle() }
})

import { expect } from "bun:test"
import { isolatedTests } from "./v3-contract-process"
import { engines, readAll, tick, unreadCalls } from "./unread-calls-fixture"

const test = isolatedTests(import.meta.url)
const settle = {
  cancelled: (h: Awaited<ReturnType<typeof unreadCalls>>, id: string) => h.server().cancelToolCall(id),
  finished: (h: Awaited<ReturnType<typeof unreadCalls>>, id: string) =>
    h.server().resolveToolResult({ callId: id, result: "Kiro reported tool failure", isError: true }),
}

for (const engine of engines) for (const how of ["cancelled", "finished"] as const) for (const lost of ["first", "second"])
  test(`${engine} drops only the ${lost} call when it is ${how} before the host reads it`, async () => {
    const h = await unreadCalls(engine), healthy = lost === "first" ? "second" : "first"
    try {
      const result = await h.request()
      await h.queued()
      settle[how](h, lost)
      await tick()
      const { parts, ended } = await readAll(result.stream)
      expect(ended).toBe(true)
      expect(parts.filter(part => part.type === "tool-call")).toEqual([
        { type: "tool-call", toolCallId: healthy, toolName: "echo", input: JSON.stringify({ value: healthy }) }
      ])
      expect(parts.some(part => part.type.startsWith("tool-") && (part.id ?? part.toolCallId) === lost)).toBe(false)
      expect(parts.some(part => part.type === "error")).toBe(false)
      expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls" } })
      const [turn] = h.pendingTurns.values()
      expect([...turn.pendingToolCalls.keys()]).toEqual([healthy])
      const [prompt] = h.prompts
      void h.held.get(healthy)!.then(() => { h.say("continued", prompt); prompt!.process.reply(prompt!.id, { stopReason: "end_turn" }) })
      h.answer([healthy])
      const next = await readAll((await h.request()).stream)
      expect(await h.held.get(healthy)).toMatchObject({ status: "success", result: `${healthy} result` })
      expect(next.parts.filter(part => part.type === "text-delta").map(part => part.delta)).toEqual(["continued"])
      expect(h.prompts).toHaveLength(1)
    } finally { await h.dispose() }
  })

for (const engine of engines) test(`${engine} fails a segment whose every call settled unread and frees the session for the next request`, async () => {
  const h = await unreadCalls(engine, ["first", "second"], { "x-session-affinity": "conversation" })
  try {
    const result = await h.request()
    await h.queued()
    settle.finished(h, "first")
    settle.cancelled(h, "second")
    await tick()
    const { parts, ended } = await readAll(result.stream)
    expect(ended).toBe(true)
    expect(parts.filter(part => part.type.startsWith("tool-"))).toEqual([])
    expect(parts.filter(part => part.type === "error")).toHaveLength(1)
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "error" } })
    expect(h.pendingTurns.size).toBe(0)
    expect(h.turns.cancel({ sessionId: "host" })).toBe(false)
    expect(h.processes[0]!.messages.filter(message => message.method === "session/cancel")).toHaveLength(1)
    const next = await readAll((await h.request()).stream)
    expect(next.ended).toBe(true)
    expect(next.parts.some(part => part.type === "error")).toBe(false)
    expect(next.parts.filter(part => part.type === "text-delta").map(part => part.delta)).toEqual(["answered"])
  } finally { await h.dispose() }
})

for (const lost of [["first"], ["first", "second"]])
  test(`a recovered request drops ${lost.length === 1 ? "one settled call" : "every settled call"} while its own reader waits`, async () => {
    const h = await unreadCalls("v3", undefined, {}, 1)
    try {
      const result = await h.request()
      await h.queued()
      for (let i = 0; i < 20; i++) await tick()
      for (const id of lost) settle.finished(h, id)
      const { parts, ended } = await readAll(result.stream)
      expect(ended).toBe(true)
      expect(parts.filter(part => part.type === "tool-call").map(part => part.toolCallId)).toEqual(lost.length === 1 ? ["second"] : [])
      expect(parts.filter(part => part.type === "error")).toHaveLength(lost.length === 1 ? 0 : 1)
      expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: lost.length === 1 ? "tool-calls" : "error" } })
      expect([...h.pendingTurns.values()].flatMap(turn => [...turn.pendingToolCalls.keys()])).toEqual(lost.length === 1 ? ["second"] : [])
    } finally { await h.dispose() }
  })

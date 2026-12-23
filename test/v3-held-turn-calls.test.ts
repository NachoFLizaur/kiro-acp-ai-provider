import { expect } from "bun:test"
import { isolatedTests } from "./v3-contract-process"
import { readAll, tick, unreadCalls, until } from "./unread-calls-fixture"

const test = isolatedTests(import.meta.url)

async function heldTurn() {
  const h = await unreadCalls("v3", ["first"])
  const opened = h.request().then(result => readAll(result.stream, 4000))
  await until(() => h.prompts.length === 1)
  await h.queued()
  await opened
  const { sessionId } = h.prompts[0]!
  const serverName = Reflect.get(h.client, "sessionMcpEntries").get(sessionId)[0].name
  const carried = async (callId: string) => {
    await until(() => h.server().hasPendingCall(callId))
    await tick()
  }
  const resume = async () => {
    h.answer(["first"])
    const reading = readAll((await h.request()).stream, 4000)
    await h.held.get("first")
    return reading
  }
  return { ...h, sessionId, serverName, carried, resume }
}

for (const failureReason of ["cancelled", "error"]) test(`a call announced while its turn is held is not handed out after Kiro reports ${failureReason}`, async () => {
  const h = await heldTurn()
  try {
    h.update({ sessionUpdate: "tool_call", toolCallId: "native", toolName: "echo", rawInput: { value: "second" }, _meta: { kiro: { serverName: h.serverName } } })
    h.post(h.sessionId, "second")
    await h.carried("second")
    h.update({ sessionUpdate: "tool_call_update", toolCallId: "native", status: "failed", _meta: { kiro: { serverName: h.serverName, failureReason } } })
    await tick()
    expect(h.server().hasPendingCall("second")).toBe(false)
    expect(h.cancelled).toEqual(failureReason === "cancelled" ? ["second"] : [])
    const reading = h.resume()
    await h.held.get("first")
    await tick()
    h.say("done")
    h.prompts[0]!.process.reply(h.prompts[0]!.id, { stopReason: "end_turn" })
    const { parts } = await reading
    expect(parts.filter(part => part.type.startsWith("tool-"))).toEqual([])
    expect(parts.filter(part => part.type === "text-delta").map(part => part.delta)).toEqual(["done"])
  } finally { await h.dispose() }
})

for (const before of ["", "x".repeat(300_000)]) test(`a large call made while its turn is held reaches the host${before ? " after truncated text" : ""}`, async () => {
  const h = await heldTurn(), args = { value: "y".repeat(300_000) }
  try {
    if (before) h.say(before)
    h.post(h.sessionId, "large", args)
    await h.carried("large")
    const { parts } = await h.resume()
    expect(parts.filter(part => part.type === "tool-call").map(part => part.toolCallId)).toEqual(["large"])
    expect(parts.find(part => part.type === "tool-call").input).toBe(JSON.stringify(args))
    expect(parts.some(part => part.type === "text-delta" && part.delta.includes("was truncated"))).toBe(!!before)
  } finally { await h.dispose() }
})

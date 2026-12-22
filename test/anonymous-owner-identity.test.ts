import { expect, test } from "bun:test"
import { heldCallsFixture, calls, results, user } from "./held-calls-fixture"
import { deadline } from "./v3-call-fixture"

const headers = { "x-session-affinity": undefined, "x-opencode-session-id": undefined } as any
const good = { type: "text", value: "HOST OUTPUT" }

async function twoAnonymousTurns(engine: "v2" | "v3") {
  const h = await heldCallsFixture(engine, ["one"])
  await h.send([user("task one")], { headers })
  const first = h.processes[0]!.messages.findLast(message => message.method === "session/prompt").id
  h.onCancel(process => process.reply(first, { stopReason: "cancelled" }))
  h.next((_, process) => { h.announce(["two"], process); void h.hold("two") })
  await h.send([user("task two")], { headers })
  h.next((message, process) => process.reply(message.id, { stopReason: "end_turn" }))
  return h
}

/** Send both results after an unknown history; a changed input means the call is not the waiting one. */
async function replay(h: Awaited<ReturnType<typeof twoAnonymousTurns>>, changed: string[]) {
  const both = calls("one", "two")
  for (const part of both.content) if (changed.includes(part.toolCallId)) part.input = { changed: true }
  const { body } = await deadline(h.send([user("unknown history"), both, results({ one: good, two: good })], { headers }), 4000)
  expect(body).toContain("unknown history")
  const cancels = h.processes[0]!.messages.filter(message => message.method === "session/cancel")
  return [...new Set(cancels.map(message => message.params.sessionId))]
}

for (const engine of ["v2", "v3"] as const) {
  test(`${engine} only the turn whose calls match is cancelled when another one shares an id`, async () => {
    const h = await twoAnonymousTurns(engine)
    try {
      const [first, second] = h.prompts.map(prompt => prompt.sessionId)
      expect(await replay(h, ["two"])).toEqual([first])
      expect([...Reflect.get(h.model, "pendingTurns").keys()]).toEqual([second])
      expect(h.client.getIPCServer()!.hasPendingCall("two")).toBe(true)
    } finally { await h.dispose() }
  })

  for (const [name, changed] of [["no turn matches", ["one", "two"]], ["several turns match", []]] as const)
    test(`${engine} nothing is cancelled when ${name}`, async () => {
      const h = await twoAnonymousTurns(engine)
      try {
        expect(await replay(h, [...changed])).toEqual([])
        expect(Reflect.get(h.model, "pendingTurns").size).toBe(2)
        expect(h.cancelled).toEqual([])
      } finally { await h.dispose() }
    })
}

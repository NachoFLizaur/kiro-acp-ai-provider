import { expect, test } from "bun:test"
import { calls, heldCallsFixture, results, user } from "./held-calls-fixture"
import { deadline } from "./v3-call-fixture"

const LATE = "[late tool result]"
const answered = (question: string, ...ids: string[]) =>
  [user(question), ...ids.flatMap(id => [calls(id), results({ [id]: { type: "text", value: `${id} result` } })])]
const settle = () => new Promise(resolve => setTimeout(resolve, 10))

for (const engine of ["v2", "v3"] as const) for (const phase of ["answering", "waiting for another tool call"])
  test(`${engine}: the host can cancel the replay of a lost parallel turn while it is ${phase}`, async () => {
    const h = await heldCallsFixture(engine, ["main"])
    const cancels = () => h.processes.flatMap(p => p.messages).filter(m => m.method === "session/cancel").map(m => m.params.sessionId)
    try {
      await h.send([user("Main question")])
      h.next((_, process) => { h.announce(["side"], process); void h.hold("side") })
      await h.send([user("Side question")])
      expect(h.prompts[1].sessionId).not.toBe(h.prompts[0].sessionId)
      h.processes[0]!.exit(1)
      await Promise.all(h.responses.values())
      await settle()

      let replaying!: () => void
      const started = new Promise<void>(resolve => { replaying = resolve })
      h.next((_, process) => {
        if (phase !== "answering") {
          h.announce(["again"], process)
          void h.hold("again")
        }
        replaying()
      })
      h.onCancel(process => process.reply(process.messages.findLast(m => m.method === "session/prompt").id, { stopReason: "cancelled" }))
      const replay = h.send(answered("Side question", "side"))
      await deadline(started)
      if (phase !== "answering") await deadline(replay)
      const { sessionId } = h.prompts[2]
      expect(cancels()).not.toContain(sessionId)
      expect(h.turns.cancel({ sessionId: "host" })).toBe(true)
      expect(cancels()).toContain(sessionId)
      const { parts } = await deadline(replay)
      if (phase === "answering") expect(parts.at(-1)).toMatchObject({ type: "error", error: { message: "Request was cancelled by user" } })
      else expect(await h.responses.get("again")).toMatchObject({ code: "TOOL_CANCELLED" })
      await settle()

      const late = phase === "answering" ? answered("Side question", "side") : answered("Side question", "side", "again")
      expect((await deadline(h.send(late))).body).toBe(LATE)
      expect(h.prompts).toHaveLength(3)
      expect(h.turns.cancel({ sessionId: "host" })).toBe(false)
    } finally { await h.dispose() }
  })

for (const engine of ["v2", "v3"] as const) test(`${engine}: a finished replay of a parallel turn is no longer cancellable`, async () => {
  const h = await heldCallsFixture(engine, ["main"])
  try {
    await h.send([user("Main question")])
    h.next((_, process) => { h.announce(["side"], process); void h.hold("side") })
    await h.send([user("Side question")])
    h.processes[0]!.exit(1)
    await Promise.all(h.responses.values())
    await settle()
    h.next((m, process) => process.reply(m.id, { stopReason: "end_turn" }))
    expect((await deadline(h.send(answered("Side question", "side")))).body).toContain("side result")
    expect((await deadline(h.send(answered("Main question", "main")))).body).toContain("main result")
    await settle()
    expect(h.turns.cancel({ sessionId: "host" })).toBe(false)
  } finally { await h.dispose() }
})

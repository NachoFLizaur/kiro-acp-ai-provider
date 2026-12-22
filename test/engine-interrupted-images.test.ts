import { expect, test } from "bun:test"
import { heldCallsFixture, PNG, calls, results, user } from "./held-calls-fixture"

const outputs = {
  good: { type: "text", value: "GOOD OUTPUT" },
  image: { type: "content", value: [{ type: "text", text: "IMAGE TEXT" }, PNG] },
}
const history = [user("task"), calls("good", "image"), results(outputs)]

for (const engine of ["v2", "v3"] as const) test(`${engine} does not restart a turn interrupted after its images were handed over`, async () => {
  const h = await heldCallsFixture(engine, ["good", "image"])
  try {
    await h.send([user("task")])
    h.next(() => {})
    const followUp = h.send(history)
    while (h.prompts.length < 2) await Bun.sleep(1)
    expect(h.turns.cancel({ sessionId: "host" })).toBe(true)
    await followUp
    expect(h.cancelled).toEqual([])
    expect((await h.send(history)).body).toBe("[late tool result]")
    expect(h.prompts).toHaveLength(2)
    h.next((message, process) => process.reply(message.id, { stopReason: "end_turn" }))
    const { body } = await h.send([...history, user("next question")], { headers: { "x-session-reset": "true" } })
    expect(body).toContain("GOOD OUTPUT")
    expect(body).toContain("IMAGE TEXT")
    expect(body).not.toContain("Tool execution was cancelled")
  } finally { await h.dispose() }
})

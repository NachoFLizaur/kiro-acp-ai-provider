import { expect, spyOn, test } from "bun:test"
import { calls, heldCallsFixture, results, user } from "./held-calls-fixture"
import { affinity, engines, sessionFixture, turn } from "./session-choice-fixture"
import { deadline } from "./v3-call-fixture"
import { tick } from "./unread-calls-fixture"

for (const engine of engines) test(`${engine} ends a cancelled request that waits for another set-up of its conversation`, async () => {
  const h = sessionFixture(engine), model = h.model(), abort = new AbortController(), headers = affinity("chat")
  let release!: () => void, enter!: () => void
  const gate = new Promise<void>(resolve => { release = resolve }), entered = new Promise<void>(resolve => { enter = resolve })
  const setUp = Reflect.get(model, "ensureEffort")
  Reflect.set(model, "ensureEffort", async () => { enter(); await gate })
  try {
    const first = turn(model, { headers, prompt: [user("one")] })
    await deadline(entered)
    const waiting = turn(model, { headers, prompt: [user("two")], abortSignal: abort.signal })
    await tick()
    abort.abort()
    expect((await deadline(waiting, 200)).error.message).toBe("Request was cancelled by user")
    release()
    expect((await deadline(first)).error).toBeUndefined()
    Reflect.set(model, "ensureEffort", setUp)
    expect((await deadline(turn(model, { headers, prompt: [user("three")] }))).error).toBeUndefined()
    expect(h.prompts()).toHaveLength(2)
  } finally { release(); await h.dispose() }
})

test("a turn that continues after its prompt ended does not block a request waiting for its conversation", async () => {
  const h = await heldCallsFixture("v3", ["one"])
  let steer: ReturnType<typeof spyOn> | undefined
  try {
    await h.send([user("task")])
    let other: ReturnType<typeof h.send> | undefined
    steer = spyOn(h.client, "steer").mockImplementation(async () => {
      other = h.send([user("task"), user("another question")])
      h.settle(); await tick()
      return false
    })
    const history = [user("task"), calls("one"), results({ one: { type: "text", value: "HOST OUTPUT" } }), user("also as JSON")]
    const continued = await deadline(h.send(history), 4000)
    expect(continued.parts.some(part => part.type === "error")).toBe(false)
    expect((await deadline(other!, 4000)).parts.some(part => part.type === "error")).toBe(false)
    const sent = h.prompts.map(prompt => JSON.stringify(prompt.prompt)).filter(text => text.includes("also as JSON"))
    expect(sent).toHaveLength(1)
    expect(sent[0].split("HOST OUTPUT")).toHaveLength(2)
    expect((await deadline(h.send([user("task"), user("last")]), 4000)).parts.some(part => part.type === "error")).toBe(false)
  } finally { steer?.mockRestore(); await h.dispose() }
})

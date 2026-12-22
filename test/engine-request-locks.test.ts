import { expect, test } from "bun:test"
import { affinity, engines, sessionFixture, turn, user } from "./session-choice-fixture"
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

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { anyAbortSignal } from "../src/abort-signals"
import { heldCallsFixture, PNG, calls, results, user } from "./held-calls-fixture"

const native = AbortSignal.any

for (const supported of [true, false]) describe(`AbortSignal.any available=${supported}`, () => {
  beforeEach(() => { if (!supported) Reflect.set(AbortSignal, "any", undefined) })
  afterEach(() => { Reflect.set(AbortSignal, "any", native) })

  test("the first abort wins and passes on its reason", () => {
    const first = new AbortController(), second = new AbortController()
    const signal = anyAbortSignal(first.signal, undefined, second.signal)
    let aborts = 0
    signal.addEventListener("abort", () => { aborts++ })
    expect(signal.aborted).toBe(false)
    second.abort("second"); first.abort("first")
    expect(signal.aborted).toBe(true)
    expect(signal.reason).toBe("second")
    expect(aborts).toBe(1)
  })

  test("an already aborted source aborts at once and a single source is returned unchanged", () => {
    const source = new AbortController()
    expect(anyAbortSignal(undefined, source.signal)).toBe(source.signal)
    source.abort("done")
    expect(anyAbortSignal(new AbortController().signal, source.signal).reason).toBe("done")
  })

  test("an image hand-over completes", async () => {
    const h = await heldCallsFixture("v3", ["image"])
    try {
      await h.send([user("task")])
      const { parts } = await h.send([user("task"), calls("image"), results({ image: { type: "content", value: [PNG] } })], {
        abortSignal: new AbortController().signal
      })
      expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
      expect(h.prompts).toHaveLength(2)
    } finally { await h.dispose() }
  })
})

test("the fallback removes its listeners from every source after an abort", () => {
  Reflect.set(AbortSignal, "any", undefined)
  const first = new AbortController(), second = new AbortController()
  const added = [first, second].map(source => spyOn(source.signal, "addEventListener"))
  const removed = [first, second].map(source => spyOn(source.signal, "removeEventListener"))
  try {
    anyAbortSignal(first.signal, second.signal)
    first.abort()
    for (const [index, spy] of added.entries()) {
      expect(spy).toHaveBeenCalledTimes(1)
      expect(removed[index].mock.calls.map(call => call[1])).toEqual(spy.mock.calls.map(call => call[1]))
    }
  } finally { Reflect.set(AbortSignal, "any", native) }
})

import { expect, spyOn, test } from "bun:test"
import { cancelledPromptEnd, trackPrompt } from "../src/cancelled-prompts"

const aborted = () => AbortSignal.abort()

test("only an open cancelled prompt of the same client and session is waited for", () => {
  const client = {}, timer = spyOn(globalThis, "setTimeout")
  try {
    expect(cancelledPromptEnd(client, "one")).toBeUndefined()
    trackPrompt(client, "one", new Promise(() => {}), new AbortController().signal)
    trackPrompt(client, "two", new Promise(() => {}), aborted())
    expect(cancelledPromptEnd(client, "one")).toBeUndefined()
    expect(cancelledPromptEnd({}, "two")).toBeUndefined()
    expect(timer).not.toHaveBeenCalled()
    expect(cancelledPromptEnd(client, "two", aborted())).toBeInstanceOf(Promise)
  } finally { timer.mockRestore() }
})

for (const outcome of ["resolved", "rejected"]) test(`a ${outcome} prompt ends the wait and is forgotten`, async () => {
  const client = {}, sent = Promise.withResolvers<void>(), unhandled: unknown[] = []
  const note = (error: unknown) => { unhandled.push(error) }
  process.on("unhandledRejection", note)
  try {
    trackPrompt(client, "one", sent.promise, aborted())
    const waiting = cancelledPromptEnd(client, "one")
    if (outcome === "resolved") sent.resolve()
    else sent.reject(new Error("Kiro stopped"))
    expect(await waiting).toBe("ended")
    expect(cancelledPromptEnd(client, "one")).toBeUndefined()
    await new Promise(resolve => setImmediate(resolve))
    expect(unhandled).toEqual([])
  } finally { process.off("unhandledRejection", note) }
})

test("an older prompt that ends keeps the newer one of its session", async () => {
  const client = {}, older = Promise.withResolvers<void>()
  trackPrompt(client, "one", older.promise, new AbortController().signal)
  trackPrompt(client, "one", new Promise(() => {}), aborted())
  older.resolve()
  await new Promise(resolve => setImmediate(resolve))
  expect(await cancelledPromptEnd(client, "one", aborted())).toBe("aborted")
})

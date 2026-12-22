import { expect, spyOn, test } from "bun:test"
import { steeringLedgerFor } from "../src/steering-ledger"
import { heldCallsFixture, user } from "./held-calls-fixture"

for (const engine of ["v2", "v3"] as const) test(`${engine} a cancellation while steering is reconciled sends no prompt`, async () => {
  const h = await heldCallsFixture(engine, []), abort = new AbortController(), message = { ...user("steered"), index: 0, text: "steered" }
  let clear: ReturnType<typeof spyOn> | undefined
  try {
    steeringLedgerFor(h.client).record("affinity:conversation", message, h.client, "session", "steered")
    clear = spyOn(h.client, "clearSteers").mockImplementation((async () => { abort.abort() }) as any)
    const { parts } = await h.send([user("steered")], { abortSignal: abort.signal })
    expect(parts.map(part => part.type)).toEqual(["error"])
    expect(h.prompts).toHaveLength(0)
    clear.mockResolvedValue(undefined as any)
    h.next(() => {})
    const next = h.send([user("steered")])
    while (!h.prompts.length) await Bun.sleep(1)
    h.settle()
    expect((await next).parts.some(part => part.type === "error")).toBe(false)
    expect(h.prompts[0].prompt[0].text).toBe("steered")
  } finally { clear?.mockRestore(); await h.dispose() }
})

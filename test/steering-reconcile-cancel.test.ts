import { expect, spyOn, test } from "bun:test"
import { readFileSync } from "node:fs"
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

test("v3 a cancellation while steering is reconciled keeps the session it resumed", async () => {
  const h = await heldCallsFixture("v3", []), abort = new AbortController()
  const other = [{ type: "function" as const, name: "other", inputSchema: { type: "object" as const } }]
  let clear: ReturnType<typeof spyOn> | undefined
  try {
    h.next(() => {})
    const first = h.send([user("first")])
    while (!h.prompts.length) await Bun.sleep(1)
    h.settle(); await first
    const { sessionId } = h.prompts[0], path = h.client.getSessionToolsFilePath(sessionId)!, before = readFileSync(path, "utf8")
    steeringLedgerFor(h.client).record("affinity:conversation", { ...user("steered"), index: 1, text: "steered" }, h.client, sessionId, "steered")
    clear = spyOn(h.client, "clearSteers").mockImplementation((async () => { abort.abort() }) as any)
    const result = await h.model.doStream({ tools: other, prompt: [user("first"), user("steered")], abortSignal: abort.signal,
      headers: { "x-session-affinity": "conversation", "x-opencode-session-id": "host" } })
    const parts: any[] = []
    for await (const part of result.stream) parts.push(part)
    expect(parts.map(part => part.type)).toEqual(["error"])
    expect(h.prompts).toHaveLength(1)
    expect(h.client.getResidentSession(sessionId)?.sessionId).toBe(sessionId)
    expect(readFileSync(path, "utf8")).toBe(before)
    expect(h.processes[0]!.messages.some(message => message.method === "session/close" && message.params.sessionId === sessionId)).toBe(false)
  } finally { clear?.mockRestore(); await h.dispose() }
})

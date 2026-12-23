import { expect, spyOn } from "bun:test"
import { lostTurnFixture } from "./v3-lost-turn-fixture"
import { deadline } from "./v3-call-fixture"
import { isolatedTests } from "./v3-contract-process"
import { TurnRegistry } from "../src/turn-registry"

const test = isolatedTests(import.meta.url)
for (const reason of ["abort", "timeout"] as const) test(`image handoff releases the conversation when the cancelled prompt never settles: ${reason}`, async () => {
  const turns = new TurnRegistry(), h = await lostTurnFixture(undefined, turns), abort = new AbortController()
  h.history.at(-1).content[0].output = { type: "content", value: [{ type: "image-data", data: "aW1hZ2U=", mediaType: "image/png" }] }
  let timer: ReturnType<typeof spyOn> | undefined
  const schedule = globalThis.setTimeout
  h.handle((message, process) => {
    if (message.method === "session/cancel") { if (reason === "abort") queueMicrotask(() => abort.abort()); return true }
    if (message.method === "session/prompt") { process.reply(message.id, { stopReason: "end_turn" }); return true }
  })
  try {
    if (reason === "timeout")
      timer = spyOn(globalThis, "setTimeout").mockImplementation(((callback: any, delay?: number, ...args: any[]) => schedule(callback, delay === 5000 ? 1 : delay, ...args)) as any)
    const waiting = h.model.doStream({ tools: h.tools, headers: h.headers, prompt: h.history, abortSignal: abort.signal })
    if (reason === "timeout") await expect(deadline(waiting, 1000)).rejects.toThrow("Cancelled prompt did not settle")
    else {
      const result = await deadline(waiting, 1000), parts: any[] = []
      for await (const part of result.stream) parts.push(part)
      expect(parts.map(part => part.type)).toEqual(["error"])
    }
    timer?.mockRestore(); timer = undefined
    expect(Reflect.get(turns, "turns").size).toBe(0)
    expect(turns.cancel({ sessionId: "host" })).toBe(false)
    const next = await deadline(h.model.doStream({ tools: h.tools, headers: h.headers, prompt: [{ role: "user", content: [{ type: "text", text: "next" }] }] }), 1000)
    for await (const _ of next.stream) {}
    expect(h.client.getIPCServer()!.getPendingCount()).toBe(0)
  } finally { timer?.mockRestore(); await h.dispose() }
})

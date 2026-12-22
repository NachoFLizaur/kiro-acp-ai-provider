import { expect, test } from "bun:test"
import { lostTurn } from "../src/lost-turns"
import { engines, readAll, tick, unreadCalls } from "./unread-calls-fixture"

const lose = (h: Awaited<ReturnType<typeof unreadCalls>>, engine: string) => engine === "v2" ? h.processes[0]!.exit(1)
  : h.update({ sessionUpdate: "current_mode_update", currentModeId: "vibe" })
const settle = () => new Promise(resolve => setTimeout(resolve, 10))

for (const engine of engines) test(`${engine} still replays a refused turn after the signals of its finished requests fire`, async () => {
  const h = await unreadCalls(engine), first = new AbortController(), refused = new AbortController()
  try {
    Reflect.get(h.model, "config").contextWindow = 10_000
    const opening = h.request({ abortSignal: first.signal }).then(result => readAll(result.stream, 4000))
    while (!h.prompts.length) await tick()
    await h.queued()
    await opening
    lose(h, engine)
    await settle()
    h.answer(["first", "second"])
    const large = [{ role: "user", content: [{ type: "text", text: "x".repeat(50_000) }] }, ...h.history.slice(1)]
    await expect(h.request({ prompt: large, abortSignal: refused.signal }))
      .rejects.toMatchObject({ data: { reason: "replay-protected-content-too-large" } })
    first.abort(); refused.abort()
    await tick()
    expect(lostTurn(h.client, "first")?.state).toBe("waiting")
    const { parts } = await readAll((await h.request()).stream)
    expect(parts.filter(part => part.type === "text-delta").map(part => part.delta)).toEqual(["answered"])
    expect(h.prompts).toHaveLength(2)
    for (const id of ["first", "second"]) expect(h.prompts[1].text.split(`${id} result`)).toHaveLength(2)
    expect(h.turns.cancel({ sessionId: "host" })).toBe(false)
  } finally { await h.dispose() }
})

for (const engine of engines) test(`${engine} leaves nothing to cancel when an unread turn is lost and its request aborted`, async () => {
  const h = await unreadCalls(engine), abort = new AbortController()
  try {
    const { stream } = await h.request({ abortSignal: abort.signal })
    await h.queued()
    lose(h, engine)
    await settle()
    abort.abort()
    await tick()
    await readAll(stream)
    expect(h.pendingTurns.size).toBe(0)
    expect(h.turns.cancel({ sessionId: "host" })).toBe(false)
  } finally { await h.dispose() }
})

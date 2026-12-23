import { expect } from "bun:test"
import { existsSync } from "node:fs"
import { isolatedTests } from "./v3-contract-process"
import { engines, readAll, tick, unreadCalls } from "./unread-calls-fixture"

const test = isolatedTests(import.meta.url)
const calls = (parts: any[]) => parts.filter(part => part.type === "tool-call").map(part => part.toolCallId)

for (const engine of engines) for (const by of ["host turn", "abort signal"] as const) for (const read of [true, false])
  test(`${engine} leaves nothing of an unread turn behind after the ${by} cancels it, stream read=${read}`, async () => {
    const h = await unreadCalls(engine), abort = new AbortController()
    try {
      const result = await h.request({ abortSignal: abort.signal })
      await h.queued()
      const lane = Reflect.get(h.model, "sessionToolsFiles").get(h.prompts[0].sessionId)
      expect(existsSync(lane.filePath)).toBe(true)
      if (by === "abort signal") abort.abort()
      else expect(h.turns.cancel({ sessionId: "host" })).toBe(true)
      await tick()
      if (read) expect((await readAll(result.stream)).ended).toBe(true)
      await tick()
      expect(h.turns.cancel({ sessionId: "host" })).toBe(false)
      expect(h.pendingTurns.size).toBe(0)
      expect(h.client.getLaneRouter()!.getLaneCount()).toBe(0)
      expect(Reflect.get(h.model, "sessionToolsFiles").size).toBe(0)
      expect(existsSync(lane.filePath)).toBe(false)
      expect(h.cancelled.sort()).toEqual(["first", "second"])
      h.answer(["first", "second"])
      const late = await readAll((await h.request()).stream)
      expect(late.parts.some(part => part.type === "error" || part.type === "text-delta")).toBe(false)
      expect(h.prompts).toHaveLength(1)
    } finally { await h.dispose() }
  })

for (const engine of engines) for (const lost of engine === "v3" ? [0, 1] : [0])
  test(`${engine} keeps a delivered tool step waiting when its request signal fires afterwards, recovered=${!!lost}`, async () => {
    const h = await unreadCalls(engine, undefined, {}, lost), abort = new AbortController()
    try {
      const result = await h.request({ abortSignal: abort.signal })
      const reading = readAll(result.stream)
      await h.queued()
      const { parts, ended } = await reading
      expect(ended).toBe(true)
      expect(calls(parts)).toEqual(["first", "second"])
      abort.abort()
      await tick()
      expect(h.pendingTurns.size).toBe(1)
      expect(h.cancelled).toEqual([])
      expect(h.turns.cancel({ sessionId: "host" })).toBe(true)
      expect(h.turns.cancel({ sessionId: "host" })).toBe(false)
    } finally { await h.dispose() }
  })

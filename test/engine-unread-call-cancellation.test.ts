import { expect } from "bun:test"
import { isolatedTests } from "./v3-contract-process"
import { engines, readAll, tick, unreadCalls } from "./unread-calls-fixture"

const test = isolatedTests(import.meta.url)
const calls = (parts: any[]) => parts.filter(part => part.type.startsWith("tool-"))

for (const engine of engines) for (const by of ["host turn", "abort signal"] as const)
  test(`${engine} ends an unread tool segment cancelled by the ${by} without delivering its calls`, async () => {
    const h = await unreadCalls(engine), abort = new AbortController()
    try {
      const result = await h.request({ abortSignal: abort.signal })
      await h.queued()
      if (by === "abort signal") abort.abort()
      else expect(h.turns.cancel({ sessionId: "host" })).toBe(true)
      await tick()
      const { parts, ended } = await readAll(result.stream)
      expect(ended).toBe(true)
      expect(calls(parts)).toEqual([])
      expect(parts.at(-1)).toMatchObject({ type: "error", error: { message: "Request was cancelled by user" } })
      expect(parts.some(part => part.type === "finish")).toBe(false)
      expect(await h.held.get("first")).toMatchObject({ code: "TOOL_CANCELLED" })
      expect(await h.held.get("second")).toMatchObject({ code: "TOOL_CANCELLED" })
      const next = await readAll((await h.request()).stream)
      expect(next.parts.filter(part => part.type === "text-delta").map(part => part.delta)).toEqual(["answered"])
      expect(next.parts.some(part => part.type === "error")).toBe(false)
    } finally { await h.dispose() }
  })

for (const engine of engines) test(`${engine} stops after the first delivered call when the turn is cancelled`, async () => {
  const h = await unreadCalls(engine)
  try {
    const result = await h.request(), reader = result.stream.getReader(), seen: any[] = []
    await h.queued()
    while (seen.at(-1)?.type !== "tool-call") seen.push((await reader.read()).value)
    expect(seen.at(-1).toolCallId).toBe("first")
    await tick()
    h.turns.cancel({ sessionId: "host" })
    reader.releaseLock()
    const { parts, ended } = await readAll(result.stream)
    expect(ended).toBe(true)
    expect(calls(parts)).toEqual([])
    expect(parts.map(part => part.type)).toEqual(["error"])
  } finally { await h.dispose() }
})

test("a recovered request ends without calls when its unread step is cancelled", async () => {
  const h = await unreadCalls("v3", undefined, {}, 1)
  try {
    const result = await h.request()
    await h.queued()
    for (let i = 0; i < 20; i++) await tick()
    h.turns.cancel({ sessionId: "host" })
    const { parts, ended } = await readAll(result.stream)
    expect(ended).toBe(true)
    expect(calls(parts)).toEqual([])
    expect(parts.some(part => part.type === "error")).toBe(true)
  } finally { await h.dispose() }
})

import { expect, spyOn, test } from "bun:test"
import { withConversationLock } from "../src/conversation-lock"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Harness } from "./v3-fixtures"

function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done }); return { promise, resolve } }

test("conversation queues isolate keys and owners, including unkeyed setup", async () => {
  const owner = {}, entered = deferred(), release = deferred(), seen: string[] = []
  const first = withConversationLock(owner, "same", undefined, async () => { entered.resolve(); await release.promise })
  await entered.promise
  const queued = withConversationLock(owner, "same", undefined, async () => { seen.push("queued") })
  await Promise.all([withConversationLock(owner, "other", undefined, async () => { seen.push("other") }),
    withConversationLock({}, "same", undefined, async () => { seen.push("owner") }),
    withConversationLock(owner, undefined, undefined, async () => { seen.push("anonymous") })])
  expect(seen).toEqual(["anonymous", "other", "owner"])
  release.resolve(); await Promise.all([first, queued])
  expect(seen.at(-1)).toBe("queued")
})

test("a cancelled waiter cannot release its predecessor or let its successor overtake", async () => {
  const owner = {}, entered = deferred(), release = deferred(), abort = new AbortController(), seen: string[] = []
  const first = withConversationLock(owner, "same", undefined, async () => { entered.resolve(); await release.promise })
  await entered.promise
  const cancelled = withConversationLock(owner, "same", abort.signal, async () => { seen.push("cancelled") }).catch(error => error)
  abort.abort(new Error("queued cancellation"))
  expect((await cancelled).message).toBe("queued cancellation")
  const last = withConversationLock(owner, "same", undefined, async () => { seen.push("last") })
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(seen).toEqual([])
  release.resolve(); await Promise.all([first, last])
  expect(seen).toEqual(["last"])
})

for (const keyed of [false, true]) test(`pre-cancelled v3 request returns the same error-part stream, keyed=${keyed}`, async () => {
  const h = v3Harness(), abort = new AbortController()
  abort.abort()
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client })
    const parts: any[] = []
    for await (const part of (await model.doStream({ prompt: [], abortSignal: abort.signal, headers: keyed ? { "x-session-affinity": "same" } : {} })).stream) parts.push(part)
    expect(parts.map(part => part.type)).toEqual(["error"])
    expect(parts[0].error.message).toBe("Request was cancelled by user")
    expect(h.spawn).not.toHaveBeenCalled()
  } finally { await h.dispose() }
})

test("public queued cancellation has the same error shape and does not execute setup", async () => {
  const h = v3Harness(), entered = deferred(), release = deferred(), abort = new AbortController()
  const first = new KiroACPLanguageModel("model", { client: h.client }), second = new KiroACPLanguageModel("model", { client: h.client })
  const a = spyOn(first as any, "doStreamUnlocked").mockImplementation(async () => { entered.resolve(); await release.promise; return { stream: new ReadableStream({ start(c) { c.close() } }) } })
  const b = spyOn(second as any, "doStreamUnlocked")
  const options = { prompt: [], headers: { "x-session-affinity": "same" } }
  const running = first.doStream(options)
  try {
    await entered.promise
    const waiting = second.doStream({ ...options, abortSignal: abort.signal })
    abort.abort()
    const parts: any[] = []
    for await (const part of (await waiting).stream) parts.push(part)
    expect(parts.map(part => part.type)).toEqual(["error"])
    expect(parts[0].error.message).toBe("Request was cancelled by user")
    expect(b).not.toHaveBeenCalled()
  } finally { release.resolve(); await running; a.mockRestore(); b.mockRestore(); await h.dispose() }
})

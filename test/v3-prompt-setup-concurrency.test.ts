import { expect, spyOn, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { failureFixture } from "./v3-failure-fixtures"

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}
const result = () => ({ stream: new ReadableStream({ start(controller) { controller.close() } }) })
const options = (headers: Record<string, string> = {}, abortSignal?: AbortSignal) => ({ headers, abortSignal, prompt: [] })

for (const key of ["x-session-affinity", "x-opencode-session-id", "anonymous", "configured"]) test(`independent prompt setups overlap: ${key}`, async () => {
  const h = failureFixture({ engine: "v3" }), entered = deferred(), release = deferred()
  const first = new KiroACPLanguageModel("model", { client: h.client, ...(key === "configured" ? { sessionId: "first" } : {}) })
  const second = new KiroACPLanguageModel("model", { client: h.client, ...(key === "configured" ? { sessionId: "second" } : {}) })
  const a = spyOn(first as any, "startFreshPromptUnlocked").mockImplementation(async () => { entered.resolve(); await release.promise; return result() })
  const b = spyOn(second as any, "startFreshPromptUnlocked").mockImplementation(async () => result())
  let running: Promise<unknown> | undefined, other: Promise<unknown> | undefined
  try {
    running = first.doStream(options(key.startsWith("x-") ? { [key]: "one" } : {}))
    await entered.promise
    other = second.doStream(options(key.startsWith("x-") ? { [key]: "two" } : {}))
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(b).toHaveBeenCalledTimes(1)
  } finally { release.resolve(); await Promise.allSettled([running, other]); a.mockRestore(); b.mockRestore(); await h.dispose() }
})

for (const key of ["x-session-affinity", "x-opencode-session-id", "configured"]) test(`same-conversation setups remain serialized: ${key}`, async () => {
  const h = failureFixture({ engine: "v3" }), entered = deferred(), release = deferred()
  const config = { client: h.client, ...(key === "configured" ? { sessionId: "same" } : {}) }
  const first = new KiroACPLanguageModel("model", config), second = new KiroACPLanguageModel("model", config)
  const a = spyOn(first as any, "startFreshPromptUnlocked").mockImplementation(async () => { entered.resolve(); await release.promise; return result() })
  const b = spyOn(second as any, "startFreshPromptUnlocked").mockImplementation(async () => result())
  const request = options(key === "configured" ? {} : { [key]: "same" })
  let running: Promise<unknown> | undefined, other: Promise<unknown> | undefined
  try {
    running = first.doStream(request); await entered.promise
    other = second.doStream(request)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(b).not.toHaveBeenCalled()
    release.resolve(); await Promise.all([running, other])
    expect(b).toHaveBeenCalledTimes(1)
  } finally { release.resolve(); await Promise.allSettled([running, other]); a.mockRestore(); b.mockRestore(); await h.dispose() }
})

test("aborting a queued setup rejects promptly without releasing its predecessor", async () => {
  const h = failureFixture({ engine: "v3" }), entered = deferred(), release = deferred(), abort = new AbortController()
  const first = new KiroACPLanguageModel("model", { client: h.client }), second = new KiroACPLanguageModel("model", { client: h.client })
  const a = spyOn(first as any, "startFreshPromptUnlocked").mockImplementation(async () => { entered.resolve(); await release.promise; return result() })
  const b = spyOn(second as any, "startFreshPromptUnlocked").mockImplementation(async () => result())
  const request = options({ "x-session-affinity": "same" })
  let running: Promise<unknown> | undefined, waiting: Promise<unknown> | undefined, next: Promise<unknown> | undefined
  try {
    running = first.doStream(request); await entered.promise
    waiting = second.doStream({ ...request, abortSignal: abort.signal }).catch(error => error)
    const reason = new Error("queued request cancelled")
    abort.abort(reason)
    expect(await Promise.race([waiting, Bun.sleep(100).then(() => "timed out")])).toBe(reason)
    next = second.doStream(request)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(b).not.toHaveBeenCalled()
    release.resolve(); await Promise.all([running, waiting, next])
    expect(b).toHaveBeenCalledTimes(1)
  } finally { release.resolve(); await Promise.allSettled([running, waiting, next]); a.mockRestore(); b.mockRestore(); await h.dispose() }
})

import { afterEach, expect, test } from "bun:test"
import { consumeLostPrompt } from "../src/client-failure"
import { failureFixture } from "./failure-fixtures"
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

async function interrupt(h: ReturnType<typeof failureFixture>, sessionIds: string[]) {
  h.handle(message => message.method === "session/prompt")
  await h.client.start()
  const prompts = sessionIds.map(sessionId => h.client.prompt({ sessionId, prompt: [], onUpdate() {} }).catch(error => error))
  const proc = h.processes.at(-1)
  proc.stdout.end()
  await new Promise<void>(resolve => setImmediate(resolve))
  proc.emit("exit", null, "SIGKILL")
  expect((await Promise.all(prompts)).every(error => error instanceof Error)).toBe(true)
}

test("abandoned recovery markers stay bounded across repeated crashes", async () => {
  const h = failureFixture(); cleanups.push(() => h.dispose())
  const sessions: string[] = []
  for (let crash = 0; crash < 32; crash++) {
    const batch = Array.from({ length: 4 }, (_, index) => `abandoned-${crash}-${index}`)
    sessions.push(...batch)
    await interrupt(h, batch)
  }
  const retained = sessions.filter(sessionId => consumeLostPrompt(h.client, sessionId))
  expect(retained).toEqual(sessions.slice(-64))
  expect(consumeLostPrompt(h.client, sessions.at(-1)!)).toBe(false)
})

test("a new prompt forgets only its session's interrupted recovery marker", async () => {
  const h = failureFixture(); cleanups.push(() => h.dispose())
  await interrupt(h, ["restarted", "waiting"])
  h.handle(() => false)
  await h.client.start()
  await h.client.prompt({ sessionId: "restarted", prompt: [], onUpdate() {} })
  expect(consumeLostPrompt(h.client, "restarted")).toBe(false)
  expect(consumeLostPrompt(h.client, "waiting")).toBe(true)
})

test("explicit client shutdown forgets abandoned recovery markers", async () => {
  const h = failureFixture(); cleanups.push(() => h.dispose())
  await interrupt(h, ["abandoned"])
  await h.client.stop()
  expect(consumeLostPrompt(h.client, "abandoned")).toBe(false)
})

test.each(["dead", "aborted"])("an unsent prompt preserves its recovery marker: %s", async (kind) => {
  const h = failureFixture(); cleanups.push(() => h.dispose())
  await interrupt(h, ["recoverable"])
  const abort = new AbortController()
  if (kind === "aborted") { await h.client.start(); abort.abort() }
  await expect(h.client.prompt({ sessionId: "recoverable", prompt: [], onUpdate() {}, signal: abort.signal })).rejects.toBeInstanceOf(Error)
  expect(consumeLostPrompt(h.client, "recoverable")).toBe(true)
})

test.each(["exit", "abort"])("pending prompt settles after stdout closes first (%s)", async (kind) => {
  const h = failureFixture(); cleanups.push(() => h.dispose())
  h.handle((m) => m.method === "session/prompt")
  await h.client.start()
  const abort = new AbortController()
  const pending = h.client.prompt({ sessionId: "session", prompt: [], onUpdate() {}, signal: abort.signal }).catch((e) => e)
  if (kind === "exit") {
    h.processes[0].stdout.end()
    await new Promise<void>((resolve) => setImmediate(resolve))
    h.processes[0].emit("exit", null, "SIGKILL")
  } else { (h.client as any).running = false; abort.abort() }
  let timer: ReturnType<typeof setTimeout> | undefined
  const result = await Promise.race([pending, new Promise((resolve) => { timer = setTimeout(() => resolve("hung"), 50) })])
  clearTimeout(timer)
  expect(result).toBeInstanceOf(Error)
})

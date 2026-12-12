import { afterEach, expect, test } from "bun:test"
import { failureFixture } from "./failure-fixtures"
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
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

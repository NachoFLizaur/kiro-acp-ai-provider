import { afterEach, expect, test } from "bun:test"
import { deadline } from "./v3-call-fixture"
import { v3Harness } from "./v3-fixtures"

const cleanups: Array<() => unknown> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

function harness() {
  const h = v3Harness({ engine: "v2" })
  cleanups.push(() => h.dispose())
  return h
}

const closed = (port: number) => fetch(`http://127.0.0.1:${port}/health`).then(() => false, () => true)

async function startsAgain(h: ReturnType<typeof harness>) {
  expect(h.client.isRunning()).toBe(false)
  expect(h.client.getIPCServer()).toBeNull()
  expect(Reflect.get(h.client, "process")).toBeNull()
  h.handle(() => false)
  await deadline(h.client.start())
  await deadline(h.client.createSession())
}

test("a v2 start that loses its connection releases the process and the tool server", async () => {
  const h = harness()
  let port = 0
  h.handle((m, p) => { if (m.method !== "initialize") return; port = h.client.getIpcPort()!; p.exit(1); return true })
  await expect(h.client.start()).rejects.toThrow("code=1")
  expect(await closed(port)).toBe(true)
  await startsAgain(h)
})

for (const kind of ["protocol error", "exit"]) test(`a failed v2 retry without the engine argument can be started again: ${kind}`, async () => {
  const h = harness()
  let port = 0
  h.handle((m, p) => {
    if (m.method !== "initialize") return
    if (p.argv.includes("--agent-engine")) {
      p.stderr.write("error: unexpected argument '--agent-engine' found\n")
      setImmediate(() => p.exit(2))
    } else {
      port = h.client.getIpcPort()!
      if (kind === "exit") p.exit(1); else p.error(m.id, -32603, "Unexpected failure")
    }
    return true
  })
  await expect(h.client.start()).rejects.toThrow(kind === "exit" ? "code=1" : "Unexpected failure")
  expect(h.processes).toHaveLength(2)
  expect(await closed(port)).toBe(true)
  await startsAgain(h)
})

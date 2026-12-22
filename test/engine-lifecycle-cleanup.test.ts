import { afterEach, expect, spyOn, test } from "bun:test"
import { deadline } from "./v3-call-fixture"
import { v3Harness } from "./v3-fixtures"

const cleanups: Array<() => unknown> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

function harness(options: Parameters<typeof v3Harness>[0] = {}) {
  const h = v3Harness(options)
  cleanups.push(() => h.dispose())
  return h
}

function shortWaits() {
  const original = globalThis.setTimeout
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(((run: any, ms = 0, ...rest: any[]) =>
    original(run, Math.min(ms, 10), ...rest)) as any)
  cleanups.push(() => spy.mockRestore())
  return () => spy.mockRestore()
}

for (const engine of ["v2", "v3"] as const) {
  test(`${engine}: a child that closes late does not keep its tool server open after a new start`, async () => {
    const h = harness({ engine })
    await h.client.start()
    const old = h.client.getIPCServer()!, port = h.client.getIpcPort(), child = h.processes[0]!
    cleanups.push(() => old.stop())
    child.stdin.removeAllListeners("finish"); child.kill = () => true
    const restore = shortWaits()
    await h.client.stop(); restore()
    child.exit(0)
    await h.client.start()
    expect(old.getPort()).toBeNull()
    await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow()
  })
}

for (const engine of ["v2", "v3"] as const) {
  test(`${engine}: a throwing spawn releases everything the start created`, async () => {
    const h = harness({ engine }), servers: any[] = []
    h.spawn.mockImplementation((() => {
      servers.push(h.client.getIPCServer())
      throw new TypeError("spawn failed")
    }) as any)
    await expect(h.client.start()).rejects.toThrow("spawn failed")
    cleanups.push(() => servers[0]?.stop())
    expect(servers[0].getPort()).toBeNull()
    expect(h.client.getIPCServer()).toBeNull()
    for (const name of ["privateAgent", "privateSessionDirectory", "privateProcessDirectory"])
      expect(Reflect.get(h.client, name)).toBeUndefined()
  })
}

for (const engine of ["v2", "v3"] as const) {
  test(`${engine}: stop settles pending requests when the child never closes`, async () => {
    const h = harness({ engine })
    await h.client.start()
    const { sessionId } = await h.client.createSession(), child = h.processes[0]!
    h.handle(m => m.method === "session/prompt")
    const prompt = h.client.prompt({ sessionId, prompt: [], onUpdate() {} }).then(() => undefined, (error: Error) => error)
    child.stdin.removeAllListeners("finish")
    child.kill = () => { child.emit("exit", null, "SIGTERM"); return true }
    const restore = shortWaits()
    await h.client.stop(); restore()
    expect((await deadline(prompt))?.message).toBe("Client stopped")
    child.exit(0)
  })
}

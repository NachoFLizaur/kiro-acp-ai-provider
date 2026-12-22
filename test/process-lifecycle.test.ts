import { afterEach, expect, spyOn, test } from "bun:test"
import { chmodSync, existsSync, writeFileSync } from "node:fs"
import { failureFixture } from "./failure-fixtures"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

test("unclosed children retain their directories after stop, lose the tool server and prevent replacement until close", async () => {
  const h = failureFixture(); cleanups.push(() => h.dispose())
  await h.client.start(); await h.client.createSession()
  const proc = h.processes[0], profile = Reflect.get(h.client, "privateAgent"), session = Reflect.get(h.client, "privateSessionDirectory"), ipc = h.client.getIPCServer()
  const signals: string[] = []; proc.kill = (signal: string) => { signals.push(signal); return true }
  proc.stdout.end(); await new Promise<void>(resolve => setImmediate(resolve)); proc.exitCode = 1; proc.emit("exit", 1, null)
  try {
    await h.client.stop()
    expect(signals).toEqual(["SIGTERM", "SIGKILL"])
    expect(existsSync(profile.path)).toBe(true)
    expect(Reflect.get(h.client, "privateAgent")).toBe(profile)
    expect(Reflect.get(h.client, "privateSessionDirectory")).toBe(session)
    expect(Reflect.get(h.client, "process")).toBe(proc)
    expect(h.client.getIPCServer()).toBeNull(); expect(ipc!.getPort()).toBeNull()
    await expect(h.client.start()).rejects.toThrow("did not close after SIGKILL")
    expect(h.processes).toHaveLength(1)
  } finally {
    proc.emit("close", 1, null); await h.client.stop()
    expect(existsSync(profile.path)).toBe(false)
    expect(h.client.getIPCServer()).toBeNull()
  }
}, 15_000)

test("profile refusal waits for old close and late old events cannot corrupt its replacement", async () => {
  const h = failureFixture(); cleanups.push(() => h.dispose())
  await h.client.start(); const s = await h.client.createSession()
  const old = h.processes[0], reader = Reflect.get(h.client, "readline")
  const profile = Reflect.get(h.client, "privateAgent")
  chmodSync(profile.path, 0o600); writeFileSync(profile.path, "{}")
  const signals: string[] = []
  old.kill = (signal: string) => { signals.push(signal); return true }
  await expect(h.client.prompt({ sessionId: s.sessionId, prompt: [], onUpdate() {} })).rejects.toThrow("Private agent profile")
  const starting = h.client.start()
  await new Promise<void>(resolve => setImmediate(resolve))
  const beforeClose = h.processes.length
  old.emit("exit", null, "SIGTERM"); old.emit("close", null, "SIGTERM")
  await starting
  expect(beforeClose).toBe(1)
  expect(signals).toEqual(["SIGTERM"])
  expect(h.processes).toHaveLength(2)
  let request: any
  h.handle((m) => { if (m.method !== "session/new") return false; request = m; return true })
  const next = h.client.createSession()
  old.emit("exit", 1, null); old.emit("error", new Error("late old error"))
  old.stderr.write("old stderr")
  reader.emit("line", JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { sessionId: "stale" } }))
  reader.emit("close")
  expect(h.client.isRunning()).toBe(true)
  expect(h.client.getStderr()).not.toContain("old stderr")
  h.processes[1].reply(request.id, { sessionId: "new", modes: { currentModeId: "code", availableModes: [h.processes[1].mode] } })
  expect((await next).sessionId).toBe("new")
  await h.client.stop()
  expect(h.client.isRunning()).toBe(false)
  expect(Reflect.get(h.client, "process")).toBeNull()
})

test("profile refusal escalates to SIGKILL and observes close before restarting", async () => {
  const h = failureFixture(); cleanups.push(() => h.dispose())
  await h.client.start(); const s = await h.client.createSession()
  const old = h.processes[0], signals: string[] = []
  old.kill = (signal: string) => {
    signals.push(signal)
    if (signal === "SIGKILL") queueMicrotask(() => { old.emit("exit", null, signal); old.emit("close", null, signal) })
    return true
  }
  const profile = Reflect.get(h.client, "privateAgent")
  chmodSync(profile.path, 0o600); writeFileSync(profile.path, "{}")
  await expect(h.client.prompt({ sessionId: s.sessionId, prompt: [], onUpdate() {} })).rejects.toThrow("Private agent profile")
  await h.client.start()
  expect(signals).toEqual(["SIGTERM", "SIGKILL"])
  expect(h.client.isRunning()).toBe(true)
  await h.client.createSession()
})

test("a replacement launch also waits for explicit shutdown's resource teardown", async () => {
  const h = failureFixture(); cleanups.push(() => h.dispose())
  await h.client.start()
  const old = h.processes[0], ipc = h.client.getIPCServer()!
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const stop = ipc.stop.bind(ipc)
  const spy = spyOn(ipc, "stop").mockImplementation(async () => { await gate; await stop() })
  old.stdin.removeAllListeners("finish")
  old.kill = () => true
  try {
    const stopping = h.client.stop()
    await new Promise<void>(resolve => setImmediate(resolve))
    const starting = h.client.start()
    old.emit("exit", 0, null); old.emit("close", 0, null)
    await new Promise<void>(resolve => setImmediate(resolve))
    const duringCleanup = h.processes.length
    release(); await stopping; await starting
    expect(duringCleanup).toBe(1)
    expect(h.client.isRunning()).toBe(true)
    await h.client.createSession()
  } finally { release(); spy.mockRestore() }
})

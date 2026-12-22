import { afterEach, expect, spyOn, test } from "bun:test"
import * as http from "node:http"
import { ACPClient } from "../src/acp-client"
import { KiroACPConnectionError } from "../src/acp-errors"
import { resetEngineCompatibility } from "../src/engine-selection"
import { engineDefaults, engineFor } from "../src/kiro-engine"
import { deadline } from "./v3-call-fixture"
import { v3Harness } from "./v3-fixtures"

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  engineDefaults.value = "v2"
  resetEngineCompatibility()
})

function harness(options: Parameters<typeof v3Harness>[0] = {}) {
  const h = v3Harness(options)
  cleanups.push(() => h.dispose())
  return h
}

function peer(h: ReturnType<typeof v3Harness>) {
  const client = new ACPClient(h.client.getOptions())
  cleanups.push(() => client.stop())
  return client
}

async function until(ready: () => boolean) {
  for (let i = 0; i < 200 && !ready(); i++) await Bun.sleep(5)
  expect(ready()).toBe(true)
}

const failure = (promise: Promise<unknown>) => promise.then(() => undefined, (error: Error) => error)
const alive = (h: ReturnType<typeof v3Harness>) => h.processes.filter(p => !p.stdout.writableEnded)

function heldListen() {
  const listen = http.Server.prototype.listen, held: Array<() => void> = [], servers: http.Server[] = []
  const spy = spyOn(http.Server.prototype, "listen").mockImplementation(function (this: http.Server, ...args: any[]) {
    servers.push(this)
    held.push(() => { listen.apply(this, args as any) })
    return this
  } as any)
  cleanups.push(() => spy.mockRestore())
  return { held, servers, release() { spy.mockRestore(); for (const run of held.splice(0)) run() } }
}

for (const engine of ["v2", "v3"] as const) {
  test(`${engine}: concurrent starts share one process and one result`, async () => {
    const h = harness({ engine })
    const [first, second] = await deadline(Promise.all([h.client.start(), h.client.start()]))
    expect(second).toBe(first)
    expect(h.processes).toHaveLength(1)
    await expect(h.client.start()).rejects.toThrow("already running")
  })

  test(`${engine}: a failed shared start is retried by the next start`, async () => {
    const h = harness({ engine })
    let refused = false
    h.handle((m, p) => {
      if (m.method !== "initialize" || refused) return
      refused = true; p.exit(1); return true
    })
    const starts = [h.client.start(), h.client.start()].map(failure)
    expect((await deadline(Promise.all(starts))).every(error => error instanceof Error)).toBe(true)
    await deadline(h.client.start())
    expect(h.client.isRunning()).toBe(true)
    expect(h.processes).toHaveLength(2)
  })

  test(`${engine}: stopping while a start is under way leaves nothing running`, async () => {
    const h = harness({ engine })
    const starting = failure(h.client.start())
    await deadline(h.client.stop())
    expect(await deadline(starting)).toBeInstanceOf(KiroACPConnectionError)
    expect(h.client.isRunning()).toBe(false)
    expect(h.client.getIPCServer()).toBeNull()
    expect(alive(h)).toEqual([])
  })

  test(`${engine}: stopping while the tool server opens settles the start, closes it and launches nothing`, async () => {
    const h = harness({ engine }), listen = heldListen()
    const starting = failure(h.client.start())
    await until(() => listen.held.length === 1)
    await deadline(h.client.stop())
    expect(await deadline(starting)).toBeInstanceOf(KiroACPConnectionError)
    const server = listen.servers[0]!, opened = new Promise<void>(resolve => server.once("listening", () => resolve()))
    listen.release()
    await deadline(opened)
    await until(() => !server.listening)
    expect(h.processes).toEqual([])
    expect(h.client.getIPCServer()).toBeNull()
    await deadline(h.client.start())
  })

  test(`${engine}: a start requested after a stop waits for the stopped one and succeeds`, async () => {
    const h = harness({ engine })
    let held = false
    h.handle(m => { if (m.method !== "initialize" || held) return; held = true; return true })
    const stopped = failure(h.client.start())
    await until(() => held)
    const stopping = h.client.stop()
    const next = h.client.start()
    await deadline(next)
    await stopping
    expect(await stopped).toBeInstanceOf(KiroACPConnectionError)
    expect(h.processes).toHaveLength(2)
    expect(alive(h)).toHaveLength(1)
    expect(h.client.getEngineStatus().ready).toBe(true)
    await h.client.createSession()
  })

  test(`${engine}: a second stop also cancels the start queued behind the first`, async () => {
    const h = harness({ engine })
    h.handle(m => m.method === "initialize")
    const first = failure(h.client.start())
    await until(() => h.processes.length === 1)
    const stopping = [h.client.stop()], second = failure(h.client.start())
    stopping.push(h.client.stop())
    await deadline(Promise.all(stopping))
    expect(await deadline(first)).toBeInstanceOf(KiroACPConnectionError)
    expect(await deadline(second)).toBeInstanceOf(KiroACPConnectionError)
    expect(h.processes).toHaveLength(1)
  })

  test(`${engine}: a crashed client starts again once for concurrent callers`, async () => {
    const h = harness({ engine })
    await h.client.start()
    h.processes[0]!.exit(1)
    await until(() => !h.client.isRunning())
    await deadline(Promise.all([h.client.start(), h.client.start()]))
    expect(h.processes).toHaveLength(2)
    await h.client.createSession()
  })
}

test("a client stopped while another client checks v3 leaves at once and never launches", async () => {
  const h = harness(), waiting = peer(h)
  let probe: any
  h.handle((m, p) => { if (m.method !== "session/new" || probe) return; probe = () => p.reply(m.id, null); return true })
  const checking = failure(h.client.start())
  await until(() => !!probe)
  const waiter = failure(waiting.start())
  await Bun.sleep(10)
  await deadline(waiting.stop())
  expect(await deadline(waiter)).toBeInstanceOf(KiroACPConnectionError)
  expect(waiting.getIPCServer()).toBeNull()
  probe()
  await deadline(checking)
  await Bun.sleep(20)
  expect(waiting.isRunning()).toBe(false)
  expect(h.processes).toHaveLength(1)
})

for (const stage of ["initialize", "session/new", "tools", "session/close"]) {
  test(`a waiting client repeats the v3 check when its owner is stopped during ${stage}`, async () => {
    engineDefaults.value = "v3"
    const h = harness({ engine: undefined }), waiting = peer(h)
    let reached = false
    h.handle((m, p) => {
      if (reached || m.method !== (stage === "tools" ? "session/new" : stage)) return
      reached = true
      if (stage === "tools") {
        const mode = m.params._meta.kiro.modeId
        p.reply(m.id, { sessionId: "probe", modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }] })
      }
      return true
    })
    const owner = failure(h.client.start())
    await until(() => reached)
    const waiter = waiting.start()
    await Bun.sleep(10)
    await deadline(h.client.stop())
    expect(await deadline(owner)).toBeInstanceOf(KiroACPConnectionError)
    await deadline(waiter)
    expect(engineFor(waiting).id).toBe("v3")
    expect(engineFor(h.client).id).toBe("v3")
    expect(h.client.getEngineStatus().ready).toBe(false)
    expect(h.processes).toHaveLength(2)
    expect(alive(h)).toHaveLength(1)
  })
}

test("a refusal that arrives during a stop is neither cached nor answered with v2", async () => {
  engineDefaults.value = "v3"
  const h = harness({ engine: undefined })
  let stopping: Promise<void> | undefined
  h.handle((m, p) => {
    if (m.method !== "session/new" || stopping) return
    p.error(m.id, -32601, "Method not found")
    stopping = h.client.stop()
    return true
  })
  expect(await deadline(failure(h.client.start()))).toBeInstanceOf(KiroACPConnectionError)
  await stopping
  expect(h.processes).toHaveLength(1)
  await deadline(h.client.start())
  expect(engineFor(h.client).id).toBe("v3")
})

test("a waiting client checks v3 itself after another client's check failed without a stop", async () => {
  const h = harness(), waiting = peer(h)
  let probe: any
  h.handle((m, p) => { if (m.method !== "session/new" || probe) return; probe = () => p.error(m.id, -32000, "Busy"); return true })
  const owner = failure(h.client.start())
  await until(() => !!probe)
  const waiter = waiting.start()
  await Bun.sleep(10)
  probe()
  expect((await deadline(owner))?.message).toContain("Busy")
  await deadline(waiter)
  expect(h.processes).toHaveLength(2)
  expect(alive(h)).toHaveLength(1)
})

test("a v3 process that exits as its check completes is not published as ready", async () => {
  const h = harness()
  let exited = false
  h.handle((m, p) => {
    if (m.method !== "session/close" || exited) return
    exited = true
    p.reply(m.id, {})
    p.exit(1)
    return true
  })
  expect(await deadline(failure(h.client.start()))).toBeInstanceOf(KiroACPConnectionError)
  expect(h.client.getEngineStatus().ready).toBe(false)
  expect(h.client.getIPCServer()).toBeNull()
  await deadline(h.client.start())
  await deadline(h.client.createSession())
})

test("concurrent starts fall back to v2 once", async () => {
  engineDefaults.value = "v3"
  const h = harness({ engine: undefined })
  const warning = spyOn(console, "warn").mockImplementation(() => {})
  cleanups.push(() => warning.mockRestore())
  h.handle((m, p) => {
    if (m.method !== "initialize" || !p.argv.includes("v3")) return
    p.reply(m.id, { protocolVersion: 1, agentCapabilities: {} }); return true
  })
  await deadline(Promise.all([h.client.start(), h.client.start()]))
  expect(engineFor(h.client).id).toBe("v2")
  expect(h.client.getEngineStatus()).toMatchObject({ engine: "v2", ready: true })
  expect(h.processes).toHaveLength(2)
  expect(warning).toHaveBeenCalledTimes(1)
})

test("stopping during the v2 fallback leaves nothing running", async () => {
  engineDefaults.value = "v3"
  const h = harness({ engine: undefined })
  let held = false
  h.handle((m, p) => {
    if (m.method !== "initialize") return
    if (p.argv.includes("v3")) p.reply(m.id, { protocolVersion: 1, agentCapabilities: {} })
    else held = true
    return true
  })
  const starting = failure(h.client.start())
  await until(() => held)
  await deadline(h.client.stop())
  expect(await deadline(starting)).toBeInstanceOf(KiroACPConnectionError)
  expect(alive(h)).toEqual([])
  expect(h.client.getIPCServer()).toBeNull()
})

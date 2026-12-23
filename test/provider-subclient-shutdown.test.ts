import { afterEach, expect, jest, spyOn, test } from "bun:test"
import * as childProcess from "node:child_process"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createKiroAcp } from "../src/kiro-acp-provider"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { subClientsChanged } from "../src/subclient-lifecycle"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

test("provider shutdown awaits isolated clients from every created model", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "provider-shutdown-"))
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true }))
  const spawn = spyOn(childProcess, "spawn").mockImplementation(() => {
    const proc = new EventEmitter() as any
    proc.stdin = new PassThrough()
    proc.stdout = new PassThrough()
    proc.stderr = new PassThrough()
    proc.stdin.on("data", (chunk: Buffer) => {
      const request = JSON.parse(chunk.toString())
      if (request.method === "initialize") proc.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id,
        result: { agentInfo: { name: "kiro-cli", version: "3.5.0" }, agentCapabilities: {} },
      }) + "\n")
    })
    proc.stdin.on("finish", () => queueMicrotask(() => { proc.emit("exit", 0, null); proc.emit("close", 0, null) }))
    return proc
  })
  cleanups.push(() => spawn.mockRestore())
  const provider = createKiroAcp({ cwd, agent: "code" })
  cleanups.push(() => provider.shutdown())
  const children = []
  for (const id of ["model-a", "model-b"]) {
    const model = provider.languageModel(id) as KiroACPLanguageModel
    const client = provider.getClient().clone()
    cleanups.push(() => client.stop())
    await client.start()
    const path = join(String(spawn.mock.calls.at(-1)?.[2]?.cwd), ".kiro", "agents", `${client.getAgentName()}.json`)
    expect(existsSync(path)).toBe(true)
    const child = new KiroACPLanguageModel(id, { client })
    ;(model as any).subClients.set("child", { client, model: child, timer: null, openStreams: 0 })
    subClientsChanged(model, true)
    children.push({ client, path })
  }
  await provider.shutdown()
  for (const { client, path } of children) {
    expect(client.isRunning()).toBe(false)
    expect(existsSync(path)).toBe(false)
  }
})

test("provider retains only models with live subclients and stops shared clients after rejection", async () => {
  const provider = createKiroAcp()
  const shutdown = spyOn(KiroACPLanguageModel.prototype, "shutdownSubClients").mockRejectedValue(new Error("child failed"))
  const stop = spyOn(provider.getClient(), "stop").mockResolvedValue()
  try {
    const models = Array.from({ length: 100 }, (_, i) => provider.languageModel(`model-${i}`) as KiroACPLanguageModel)
    subClientsChanged(models[0]!, true)
    subClientsChanged(models[1]!, true)
    subClientsChanged(models[1]!, false)
    await provider.shutdown()
    expect(shutdown).toHaveBeenCalledTimes(1)
    expect(stop).toHaveBeenCalledTimes(1)
    await provider.shutdown()
    expect(shutdown).toHaveBeenCalledTimes(1)
    expect(stop).toHaveBeenCalledTimes(1)
  } finally { shutdown.mockRestore(); stop.mockRestore() }
})

test("provider shutdown also awaits a child whose idle stop is in flight", async () => {
  jest.useFakeTimers()
  const provider = createKiroAcp()
  const model = provider("model") as KiroACPLanguageModel
  let release!: () => void
  const stopping = new Promise<void>(resolve => { release = resolve })
  const client = { toolTimeLimits: { holdMs: 1 }, getIPCServer: () => null, stop: () => stopping }
  const entry = { client, model: { pendingTurns: new Map(), parkedTurns: new Map(), config: {} }, timer: null, openStreams: 0 }
  const shared = spyOn(provider.getClient(), "stop").mockResolvedValue()
  try {
    Reflect.get(model, "subClients").set("child", entry); subClientsChanged(model, true)
    Reflect.get(model, "scheduleSubClientCleanup").call(model, "child", entry)
    jest.advanceTimersByTime(180000)
    let done = false
    const shutdown = provider.shutdown().then(() => { done = true })
    // The shared client does not wait for the child, but the call does.
    expect(shared).toHaveBeenCalledTimes(1)
    for (let turn = 0; turn < 20; turn++) await Promise.resolve()
    expect(done).toBe(false)
    release(); await shutdown
  } finally { release(); jest.useRealTimers(); shared.mockRestore() }
})

test("a failing child stop cannot prevent another child from being stopped", async () => {
  const provider = createKiroAcp(), model = provider("model") as KiroACPLanguageModel
  const stopped: string[] = []
  const children = Reflect.get(model, "subClients") as Map<string, unknown>
  for (const id of ["failing", "healthy"]) children.set(id, { timer: null,
    model: { pendingTurns: new Map(), parkedTurns: new Map() }, client: { getIPCServer: () => null, async stop() { stopped.push(id); if (id === "failing") throw new Error("stop failed") } } })
  subClientsChanged(model, true)
  await provider.shutdown()
  expect(stopped).toEqual(["failing", "healthy"])
})

import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test"
import { PassThrough } from "node:stream"
import { createInterface } from "node:readline"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { ACPClient } from "../src/acp-client"
import { createKiroAcp } from "../src/kiro-acp-provider"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { createIPCServer } from "../src/ipc-server"
import { TurnRegistry } from "../src/turn-registry"
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider"

let cwd: string
let originalXdgDataHome: string | undefined
const cleanup: Array<() => void | Promise<void>> = []
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "cancel-turn-"))
  originalXdgDataHome = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = cwd
})
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
  if (originalXdgDataHome === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = originalXdgDataHome
  rmSync(cwd, { recursive: true, force: true })
})

async function fakeClient(client: ACPClient, ids = ["kiro-main"]) {
  const ipc = createIPCServer()
  const port = await ipc.start()
  const stdin = new PassThrough()
  const lines = createInterface({ input: stdin })
  const wire: Array<{ id?: number; method: string; params: { sessionId?: string; prompt?: unknown } }> = []
  const paths = new Map<string, string>()
  const internal = client as any
  internal.running = true
  internal.process = { stdin }
  internal.ipcServer = ipc
  internal.ipcPort = port
  internal.setupAgentConfig()
  lines.on("line", (line) => wire.push(JSON.parse(line)))
  let created = 0
  const session = (sessionId: string) => ({
    sessionId,
    modes: { currentModeId: client.getAgentName()!, availableModes: [] },
    models: { currentModelId: "test-model", availableModels: [] },
  })
  const originalStop = client.stop
  const spies = [
    spyOn(client, "createSessionWithToolsPath").mockImplementation(async (path) => {
      const id = ids[created++] ?? ids.at(-1)!
      paths.set(id, path)
      return session(id)
    }),
    spyOn(client, "createSession").mockImplementation(async () => session(ids[created++] ?? ids.at(-1)!)),
    spyOn(client, "loadSession").mockImplementation(async (id, path) => {
      if (!ids.includes(id)) throw new Error("Session is not on this client")
      if (path) paths.set(id, path)
      return session(id)
    }),
    spyOn(client, "waitForSessionTools").mockResolvedValue(true),
    spyOn(client, "stop").mockImplementation(async () => {
      internal.running = false
      internal.process = null
      await originalStop.call(client)
    }),
  ]
  const prompts = () => wire.filter((message) => message.method === "session/prompt")
  const reply = (index: number, rejected: boolean, stopReason = "cancelled") => {
    internal.handleLine(JSON.stringify({ jsonrpc: "2.0", id: prompts().at(index)!.id,
      ...(rejected ? { error: { code: -1, message: "cancelled" } } : { result: { stopReason } }),
    }))
  }
  cleanup.push(async () => {
    for (let i = 0; i < prompts().length; i++) reply(i, false)
    lines.close()
    stdin.end()
    await client.stop()
    for (const spy of spies) spy.mockRestore()
  })
  return {
    ipc, wire, paths, prompts, reply,
    update(text: string, sessionId = ids[0]) {
      internal.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {
        sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      } }))
    },
    hold(callId: string, sessionId = ids[0], laneId = paths.get(sessionId)) {
      return fetch(`http://127.0.0.1:${port}/tool/pending`, {
        method: "POST",
        headers: { authorization: `Bearer ${ipc.getSecret()}`, "content-type": "application/json" },
        body: JSON.stringify({ callId, toolName: "read", args: {}, laneId }),
      }).then((response) => response.json())
    },
  }
}

function options(sessionId: string, extra: Record<string, string> = {}): LanguageModelV3CallOptions {
  return {
    prompt: [{ role: "user", content: [{ type: "text", text: "read a file" }] }],
    tools: [{ type: "function", name: "read", inputSchema: { type: "object", properties: {} } }],
    headers: { "x-opencode-session-id": sessionId, "x-session-affinity": sessionId, ...extra },
  }
}

async function collect(stream: ReadableStream<LanguageModelV3StreamPart>) {
  const parts: LanguageModelV3StreamPart[] = []
  for await (const part of stream) parts.push(part)
  return parts
}

async function until(predicate: () => boolean) {
  for (let i = 0; i < 100 && !predicate(); i++) await Bun.sleep(2)
  expect(predicate()).toBe(true)
}

function fixture(afterMs = 0) {
  const provider = createKiroAcp({ cwd, agent: "test-agent", stall: { afterMs } })
  const model = provider.languageModel("test-model") as KiroACPLanguageModel
  return { provider, model }
}

test.each([false, true])("cancelled tool results plus new text start a fresh prompt on the same session (late rejection: %s)", async (rejected) => {
  const { provider, model } = fixture()
  const fake = await fakeClient(provider.getClient())
  const cleanupStream = spyOn(model as any, "cleanupAfterStream")
  cleanup.push(() => cleanupStream.mockRestore())
  const hostAbort = new AbortController()
  const first = await model.doStream({ ...options("host"), abortSignal: hostAbort.signal })
  const firstParts = collect(first.stream)
  const held = fake.hold("call-1")
  const secondHeld = fake.hold("call-2")
  expect((await firstParts).some((part) => part.type === "tool-call")).toBe(true)
  expect(model.getSessionId()).toBe("kiro-main")
  hostAbort.abort()
  expect(fake.wire.filter((message) => message.method === "session/cancel")).toHaveLength(0)
  expect(provider.cancelTurn({ sessionId: "kiro-main" })).toBe(false)
  expect(provider.cancelTurn({ sessionId: "missing" })).toBe(false)
  expect(provider.cancelTurn({ sessionId: "host" })).toBe(true)
  expect(cleanupStream).toHaveBeenCalledTimes(1)
  expect(model.getSessionId()).toBeNull()
  expect(fake.ipc.getLaneRouter().getLaneCount()).toBe(0)
  expect(provider.cancelTurn({ sessionId: "host" })).toBe(false)
  expect(fake.wire.filter((message) => message.method === "session/cancel")).toEqual([
    { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "kiro-main" } },
  ])
  expect(await held).toMatchObject({ status: "error", code: "TOOL_CANCELLED" })
  expect(await secondHeld).toMatchObject({ status: "error", code: "TOOL_CANCELLED" })
  expect(fake.ipc.getPendingCount()).toBe(0)
  const nextOptions = options("host")
  nextOptions.prompt = [
    ...nextOptions.prompt,
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "call-1", toolName: "read", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "call-1", toolName: "read", output: { type: "error-text", value: "Interrupted" } }] },
    { role: "user", content: [{ type: "text", text: "Say hello instead" }] },
  ]
  const sending = model.doStream(nextOptions)
  await Bun.sleep(5)
  expect(fake.prompts()).toHaveLength(1)
  fake.reply(0, rejected)
  const next = await sending
  const nextParts = collect(next.stream)
  expect(fake.prompts()).toHaveLength(2)
  expect(fake.prompts()[1]!.params).toMatchObject({ sessionId: "kiro-main", prompt: [{ type: "text", text: "Say hello instead" }] })
  expect(cleanupStream).toHaveBeenCalledTimes(1)
  expect(fake.ipc.getLaneRouter().getLaneCount()).toBe(1)
  fake.update("hello")
  fake.reply(1, false, "end_turn")
  expect((await nextParts).some((part) => part.type === "text-delta" && part.delta === "hello")).toBe(true)
  expect(provider.cancelTurn({ sessionId: "host" })).toBe(false)
})

test("an already-aborted open stream settles buffered calls without a second cancel", async () => {
  const { provider, model } = fixture()
  const fake = await fakeClient(provider.getClient())
  const hostAbort = new AbortController()
  const remove = spyOn(hostAbort.signal, "removeEventListener")
  cleanup.push(() => remove.mockRestore())
  const result = await model.doStream({ ...options("host"), abortSignal: hostAbort.signal })
  const parts = collect(result.stream)
  const held = fake.hold("buffered")
  await until(() => fake.ipc.getPendingCount() === 1)
  hostAbort.abort()
  expect(fake.wire.filter((message) => message.method === "session/cancel")).toHaveLength(1)
  expect(provider.cancelTurn({ sessionId: "host" })).toBe(true)
  expect(await held).toMatchObject({ code: "TOOL_CANCELLED" })
  expect((await parts).map((part) => part.type)).toEqual(["error"])
  expect(remove).toHaveBeenCalledWith("abort", expect.any(Function))
  await Bun.sleep(100)
  expect(model.getSessionId()).toBeNull()
  expect(fake.ipc.getLaneRouter().getLaneCount()).toBe(0)
  expect(fake.wire.filter((message) => message.method === "session/cancel")).toHaveLength(1)
})

test("a late rejection cannot clear the successor's held turn or lane", async () => {
  const { provider, model } = fixture()
  const fake = await fakeClient(provider.getClient())
  const first = await model.doStream(options("host"))
  const firstParts = collect(first.stream)
  const held = fake.hold("first")
  await firstParts
  provider.cancelTurn({ sessionId: "host" })
  await held
  fake.reply(0, true)
  const next = await model.doStream(options("host"))
  const nextParts = collect(next.stream)
  const nextHeld = fake.hold("next")
  await nextParts
  expect(model.getSessionId()).toBe("kiro-main")
  expect(fake.ipc.getLaneRouter().getLaneCount()).toBe(1)
  expect(fake.ipc.getPendingCount()).toBe(1)
  expect(provider.cancelTurn({ sessionId: "host" })).toBe(true)
  expect(await nextHeld).toMatchObject({ code: "TOOL_CANCELLED" })
})

test("cancelling one conversation leaves another usable and rejects buffered and late bridge calls", async () => {
  const { provider, model } = fixture()
  const fake = await fakeClient(provider.getClient(), ["kiro-A", "kiro-B"])
  const a = await model.doStream(options("A"))
  const aParts = collect(a.stream)
  const aHeld = fake.hold("A-call", "kiro-A")
  await aParts
  const b = await model.doStream(options("B"))
  const bParts = collect(b.stream)
  const aPath = fake.paths.get("kiro-A")!
  fake.ipc.getLaneRouter().unregister("kiro-A")
  const buffered = fake.hold("A-buffered", "kiro-A", aPath)
  await until(() => fake.ipc.getLaneRouter().getBufferedCallCount() === 1)
  expect(provider.cancelTurn({ sessionId: "A" })).toBe(true)
  expect(await aHeld).toMatchObject({ code: "TOOL_CANCELLED" })
  expect(await buffered).toMatchObject({ code: "TOOL_CANCELLED" })
  expect(await fake.hold("A-late", "kiro-A", aPath)).toMatchObject({ code: "TOOL_CANCELLED" })
  expect(fake.wire.filter((message) => message.method === "session/cancel").map((message) => message.params.sessionId)).toEqual(["kiro-A"])
  fake.update("B still works", "kiro-B")
  fake.reply(1, false, "end_turn")
  const parts = await bParts
  expect(parts.some((part) => part.type === "text-delta" && part.delta === "B still works")).toBe(true)
  expect(parts.some((part) => part.type === "tool-call")).toBe(false)
})

test("an old bridge cannot deliver a tool call to a successor on the same Kiro session", async () => {
  const { provider, model } = fixture()
  const fake = await fakeClient(provider.getClient())
  const first = await model.doStream(options("host"))
  const firstParts = collect(first.stream)
  const oldPath = fake.paths.get("kiro-main")!
  provider.cancelTurn({ sessionId: "host" })
  await firstParts
  fake.reply(0, false)
  const next = await provider.languageModel("test-model").doStream(options("host"))
  const nextParts = collect(next.stream)
  expect(fake.paths.get("kiro-main")).not.toBe(oldPath)
  expect(await fake.hold("old-call", "kiro-main", oldPath)).toMatchObject({ code: "TOOL_CANCELLED" })
  fake.update("next")
  fake.reply(1, false, "end_turn")
  expect((await nextParts).some((part) => part.type === "tool-call")).toBe(false)
})

test.each(["child", "parent"])("cancelling %s leaves the other cloned client alone despite shared affinity", async (target) => {
  const { provider, model } = fixture()
  const parent = await fakeClient(provider.getClient(), ["kiro-parent"])
  const childClient = provider.getClient().clone()
  const child = await fakeClient(childClient, ["kiro-child"])
  const clone = spyOn(provider.getClient(), "clone").mockReturnValue(childClient)
  cleanup.push(() => clone.mockRestore())
  cleanup.push(() => model.shutdownSubClients())
  const p = await model.doStream(options("parent", { "x-session-affinity": "shared" }))
  const pParts = collect(p.stream)
  const pHeld = parent.hold("parent-call", "kiro-parent")
  await pParts
  const c = await model.doStream(options("child", { "x-session-affinity": "shared", "x-parent-session-id": "parent" }))
  const cParts = collect(c.stream)
  const cHeld = child.hold("child-call", "kiro-child")
  await cParts
  const selected = target === "child" ? child : parent
  const other = target === "child" ? parent : child
  const otherId = target === "child" ? "parent" : "child"
  expect(provider.cancelTurn({ sessionId: target })).toBe(true)
  expect(await (target === "child" ? cHeld : pHeld)).toMatchObject({ code: "TOOL_CANCELLED" })
  expect(other.ipc.getPendingCount()).toBe(1)
  expect(other.wire.filter((message) => message.method === "session/cancel")).toHaveLength(0)
  expect(selected.wire.filter((message) => message.method === "session/cancel").map((message) => message.params.sessionId)).toEqual([`kiro-${target}`])
  expect(provider.cancelTurn({ sessionId: otherId })).toBe(true)
  expect(await (target === "child" ? pHeld : cHeld)).toMatchObject({ code: "TOOL_CANCELLED" })
})

test("a one-shot side session is not registered or cancelled with the main turn", async () => {
  const { provider, model } = fixture()
  const fake = await fakeClient(provider.getClient(), ["kiro-main", "kiro-side"])
  const first = await model.doStream(options("host"))
  const firstParts = collect(first.stream)
  const held = fake.hold("main-call")
  await firstParts
  const side = await model.doStream(options("host"))
  const sideParts = collect(side.stream)
  expect(provider.cancelTurn({ sessionId: "host" })).toBe(true)
  await held
  expect(provider.cancelTurn({ sessionId: "host" })).toBe(false)
  expect(fake.wire.filter((message) => message.method === "session/cancel").map((message) => message.params.sessionId)).toEqual(["kiro-main"])
  fake.update("side response", "kiro-side")
  fake.reply(1, false, "end_turn")
  expect((await sideParts).some((part) => part.type === "text-delta" && part.delta === "side response")).toBe(true)
})

test("ephemeral toolless requests never enter the turn registry", async () => {
  const main = new ACPClient({ cwd, agent: "test-agent" })
  const ephemeral = main.clone()
  const fake = await fakeClient(ephemeral, ["kiro-title"])
  const turns = new TurnRegistry()
  const model = new KiroACPLanguageModel("test-model", {
    client: main, getEphemeralClient: () => ephemeral, turns, stall: { afterMs: 0 },
  })
  const result = await model.doStream({ ...options("host"), tools: [] })
  const parts = collect(result.stream)
  expect(turns.cancel({ sessionId: "host" })).toBe(false)
  expect(fake.wire.filter((message) => message.method === "session/cancel")).toHaveLength(0)
  fake.reply(0, false, "end_turn")
  await parts
})

test.each([false, true])("settled prompts are released from the registry (rejected: %s)", async (rejected) => {
  const { provider, model } = fixture()
  const fake = await fakeClient(provider.getClient())
  expect(provider.cancelTurn({ sessionId: "idle" })).toBe(false)
  const result = await model.doStream(options("host"))
  const parts = collect(result.stream)
  fake.reply(0, rejected, "end_turn")
  await parts
  expect(provider.cancelTurn({ sessionId: "host" })).toBe(false)
  expect(fake.wire.filter((message) => message.method === "session/cancel")).toHaveLength(0)
})

test("a missing host id never falls back to affinity", async () => {
  const { provider, model } = fixture()
  const fake = await fakeClient(provider.getClient())
  const request = options("affinity")
  delete request.headers!["x-opencode-session-id"]
  const result = await model.doStream(request)
  const parts = collect(result.stream)
  expect(provider.cancelTurn({ sessionId: "affinity" })).toBe(false)
  expect(provider.cancelTurn({ sessionId: "" })).toBe(false)
  fake.reply(0, false, "end_turn")
  await parts
})

test.each([false, true])("a resumed side session stays outside main-turn cancellation (image: %s)", async (image) => {
  const { provider, model } = fixture()
  const fake = await fakeClient(provider.getClient(), ["kiro-main", "kiro-side"])
  const first = await model.doStream(options("host"))
  const firstParts = collect(first.stream)
  const mainHeld = fake.hold("main-call")
  await firstParts
  const side = await model.doStream(options("host"))
  const sideParts = collect(side.stream)
  const sideHeld = fake.hold("side-call", "kiro-side")
  await sideParts
  const request = options("host")
  request.prompt.push(
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "side-call", toolName: "read", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "side-call", toolName: "read", output: image
      ? { type: "content", value: [{ type: "image-data", data: "aW1n", mediaType: "image/png" }] }
      : { type: "text", value: "side result" },
    }] },
  )
  const resuming = model.doStream(request)
  expect(await sideHeld).toMatchObject({ status: "success" })
  if (image) fake.reply(1, false)
  const resumed = await resuming
  const resumedParts = collect(resumed.stream)
  const before = fake.wire.filter((message) => message.method === "session/cancel").length
  expect(provider.cancelTurn({ sessionId: "host" })).toBe(true)
  expect(await mainHeld).toMatchObject({ code: "TOOL_CANCELLED" })
  expect(fake.wire.filter((message) => message.method === "session/cancel").slice(before).map((message) => message.params.sessionId)).toEqual(["kiro-main"])
  expect(provider.cancelTurn({ sessionId: "host" })).toBe(false)
  fake.update("side response", "kiro-side")
  fake.reply(image ? 2 : 1, false, "end_turn")
  expect((await resumedParts).some((part) => part.type === "text-delta" && part.delta === "side response")).toBe(true)
  expect((model as any).sideSessions.has("kiro-side")).toBe(false)
})

test("cancel clears stall and tool debounce timers before they can emit", async () => {
  const { provider, model } = fixture(100)
  const fake = await fakeClient(provider.getClient())
  jest.useFakeTimers()
  try {
    const hasPending = spyOn(fake.ipc, "hasPendingCall").mockReturnValue(true)
    cleanup.push(() => hasPending.mockRestore())
    const result = await model.doStream(options("host"))
    const parts = collect(result.stream)
    fake.ipc.getLaneRouter().route({ callId: "buffered", toolName: "read", args: {}, laneId: fake.paths.get("kiro-main") })
    expect(jest.getTimerCount()).toBe(2)
    expect(provider.cancelTurn({ sessionId: "host" })).toBe(true)
    expect(jest.getTimerCount()).toBe(0)
    jest.advanceTimersByTime(1_000)
    expect((await parts).map((part) => part.type)).toEqual(["error"])
    expect(model.getSessionId()).toBeNull()
  } finally {
    jest.clearAllTimers()
    jest.useRealTimers()
  }
})

test.each([false, true])("cancel removes an active turn's unretained tools file before its reply (rejected: %s)", async (rejected) => {
  const { provider, model } = fixture()
  const fake = await fakeClient(provider.getClient())
  const request = options("host")
  delete request.headers!["x-session-affinity"]
  const result = await model.doStream(request)
  const parts = collect(result.stream)
  const toolsPath = fake.paths.get("kiro-main")!
  expect(existsSync(toolsPath)).toBe(true)
  expect((model as any).pendingTurns.size).toBe(0)
  const cleanupStream = spyOn(model as any, "cleanupAfterStream")
  cleanup.push(() => cleanupStream.mockRestore())
  expect(provider.cancelTurn({ sessionId: "host" })).toBe(true)
  expect(existsSync(toolsPath)).toBe(false)
  expect((model as any).sessionToolsFiles.has("kiro-main")).toBe(false)
  expect(cleanupStream).toHaveBeenCalledTimes(1)
  fake.reply(0, rejected)
  await parts
  await Bun.sleep(0)
  expect(cleanupStream).toHaveBeenCalledTimes(1)
  expect((model as any).sessionToolsFiles.has("kiro-main")).toBe(false)
})

test("cancel keeps an active turn's tools file when its affinity retains the session", async () => {
  const { provider, model } = fixture()
  const fake = await fakeClient(provider.getClient())
  const result = await model.doStream(options("host"))
  const parts = collect(result.stream)
  const toolsPath = fake.paths.get("kiro-main")!
  const cleanupStream = spyOn(model as any, "cleanupAfterStream")
  cleanup.push(() => cleanupStream.mockRestore())
  expect(provider.cancelTurn({ sessionId: "host" })).toBe(true)
  expect(cleanupStream).toHaveBeenCalledTimes(1)
  expect(existsSync(toolsPath)).toBe(true)
  expect((model as any).sessionToolsFiles.get("kiro-main").filePath).toBe(toolsPath)
  fake.reply(0, false)
  await parts
})

test.each([[true, false], [true, true]])("image resumption cannot replace a successor (cancelled: %s, rejected: %s)", async (cancelled, rejected) => {
  const provider = createKiroAcp({ cwd, agent: "test-agent", sessionId: "kiro-main", stall: { afterMs: 0 } })
  const model = provider.languageModel("test-model") as KiroACPLanguageModel
  const fake = await fakeClient(provider.getClient())
  const first = await model.doStream(options("host"))
  const firstParts = collect(first.stream)
  const held = fake.hold("image-call")
  await firstParts
  const request = options("host")
  request.prompt.push(
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "image-call", toolName: "read", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "image-call", toolName: "read", output: {
      type: "content", value: [{ type: "image-data", data: "aW1n", mediaType: "image/png" }],
    } }] },
  )
  const resuming = model.doStream(request)
  expect(await held).toMatchObject({ status: "success" })
  if (cancelled) expect(provider.cancelTurn({ sessionId: "host" })).toBe(true)
  const successorHostId = cancelled ? "host" : "replacement"
  const successor = await model.doStream(options(successorHostId))
  const successorParts = collect(successor.stream)
  const successorHeld = fake.hold("successor")
  await successorParts
  const pending = (model as any).pendingTurns.get("kiro-main")
  const callback = (provider.getClient() as any).promptCallbacks.get("kiro-main")
  const handler = (fake.ipc.getLaneRouter() as any).lanes.get("kiro-main").handler
  const tools = (model as any).sessionToolsFiles.get("kiro-main")
  fake.reply(0, rejected)
  const resumed = await resuming
  const resumedParts = collect(resumed.stream)
  if (fake.prompts().length > 2) fake.reply(2, false, "end_turn")
  expect(await resumedParts).toEqual([{ type: "error", error: expect.any(Error) }])
  expect(fake.prompts()).toHaveLength(2)
  expect((model as any).pendingTurns.get("kiro-main")).toBe(pending)
  expect((provider.getClient() as any).promptCallbacks.get("kiro-main")).toBe(callback)
  expect((fake.ipc.getLaneRouter() as any).lanes.get("kiro-main").handler).toBe(handler)
  expect((model as any).sessionToolsFiles.get("kiro-main")).toBe(tools)
  expect(existsSync(tools.filePath)).toBe(true)
  expect(fake.ipc.getPendingCount()).toBe(1)
  expect(provider.cancelTurn({ sessionId: successorHostId })).toBe(true)
  expect(await successorHeld).toMatchObject({ code: "TOOL_CANCELLED" })
})

test.each([false, true])("image follow-ups deliver mid-run text only for a live continuation (retired: %s)", async (retired) => {
  const { provider, model } = fixture()
  const fake = await fakeClient(provider.getClient())
  const first = await model.doStream(options("host"))
  const firstParts = collect(first.stream)
  const held = fake.hold("image-call")
  await firstParts
  const request = options("host")
  request.prompt.push(
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "image-call", toolName: "read", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "image-call", toolName: "read", output: {
      type: "content", value: [{ type: "image-data", data: "aW1n", mediaType: "image/png" }],
    } }] },
    { role: "user", content: [{ type: "text", text: "inspect the image carefully" }] },
  )
  const resuming = model.doStream(request)
  expect(await held).toMatchObject({ status: "success" })
  if (retired) expect(provider.cancelTurn({ sessionId: "host" })).toBe(true)
  fake.reply(0, false)
  const resumedParts = collect((await resuming).stream)
  if (retired) {
    if (fake.prompts().length > 1) fake.reply(1, false, "end_turn")
    expect(await resumedParts).toEqual([{ type: "error", error: expect.any(Error) }])
    expect(fake.prompts()).toHaveLength(1)
  } else {
    expect(fake.prompts()).toHaveLength(2)
    expect(fake.prompts()[1]!.params.prompt).toEqual([
      { type: "text", text: expect.any(String) },
      { type: "image", data: "aW1n", mimeType: "image/png" },
      { type: "text", text: "inspect the image carefully" },
    ])
    fake.reply(1, false, "end_turn")
    await resumedParts
    request.prompt.push({ role: "user", content: [{ type: "text", text: "next request" }] })
    const next = collect((await model.doStream(request)).stream)
    expect(fake.prompts()[2]!.params.prompt).toEqual([{ type: "text", text: "next request" }])
    fake.reply(2, false, "end_turn")
    await next
  }
  expect(fake.wire.some(message => message.method === "_session/steer")).toBe(false)
})

test("cancellation sends new text once as a fresh query instead of steering an interrupted result", async () => {
  const { provider, model } = fixture()
  const fake = await fakeClient(provider.getClient())
  const first = collect((await model.doStream(options("host"))).stream)
  const held = fake.hold("interrupted-call")
  await first
  expect(provider.cancelTurn({ sessionId: "host" })).toBe(true)
  expect(await held).toMatchObject({ code: "TOOL_CANCELLED" })
  const request = options("host")
  request.prompt.push(
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "interrupted-call", toolName: "read", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "interrupted-call", toolName: "read", output: {
      type: "error-text", value: "Interrupted",
    } }] },
    { role: "user", content: [{ type: "text", text: "new request after interrupt" }] },
  )
  fake.reply(0, false)
  const next = collect((await model.doStream(request)).stream)
  expect(fake.prompts()).toHaveLength(2)
  expect(fake.prompts()[1]!.params).toMatchObject({ sessionId: "kiro-main",
    prompt: [{ type: "text", text: "new request after interrupt" }],
  })
  fake.reply(1, false, "end_turn")
  await next
  request.prompt.push(
    { role: "assistant", content: [{ type: "text", text: "done" }] },
    { role: "user", content: [{ type: "text", text: "next request" }] },
  )
  const last = collect((await model.doStream(request)).stream)
  expect(fake.prompts()[2]!.params.prompt).toEqual([{ type: "text", text: "next request" }])
  expect(fake.wire.some(message => message.method === "_session/steer")).toBe(false)
  fake.reply(2, false, "end_turn")
  await last
})

test.each([false, true])("finishes cancelled tool results locally without repeating the user request (already returned: %s)", async (returned) => {
  const { provider, model } = fixture()
  const fake = await fakeClient(provider.getClient())
  const first = collect((await model.doStream(options("host"))).stream)
  const held = fake.hold("late-call")
  await first
  const request = options("host")
  request.prompt.push(
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "late-call", toolName: "read", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "late-call", toolName: "read", output: {
      type: "text", value: "late result",
    } }] },
  )
  let resumed: Promise<LanguageModelV3StreamPart[]> | undefined
  if (returned) {
    resumed = collect((await model.doStream(request)).stream)
    expect(await held).toMatchObject({ status: "success" })
    expect(fake.ipc.hasPendingCall("late-call")).toBe(false)
  }
  expect(provider.cancelTurn({ sessionId: "host" })).toBe(true)
  if (!returned) expect(await held).toMatchObject({ code: "TOOL_CANCELLED" })
  if (resumed) await resumed
  fake.reply(0, false)
  const late = await model.doStream(request)
  if (fake.prompts().length > 1) fake.reply(1, false, "end_turn")
  const parts = await collect(late.stream)
  expect(late.request?.body).toBe("[late tool result]")
  expect(parts.map(part => part.type)).toEqual(["stream-start", "finish"])
  expect(fake.prompts()).toHaveLength(1)
  expect(fake.ipc.hasRetiredCall("late-call")).toBe(!returned)
  expect(fake.wire.some(message => message.method === "_session/steer")).toBe(false)
})

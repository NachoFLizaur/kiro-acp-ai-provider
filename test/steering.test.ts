import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { type ACPClient, type ACPSession, type PromptOptions, type SessionUpdate } from "../src/acp-client"
import { InstructionDeliveryLedger } from "../src/delivery-ledger"
import { LaneRouter } from "../src/lane-router"
import type { IPCServer, ToolResultRequest } from "../src/ipc-server"

type Options = Parameters<KiroACPLanguageModel["doStream"]>[0]
type Prompt = Options["prompt"]
type Message = Prompt[number]
const tools = [{ type: "function" as const, name: "bash", inputSchema: { type: "object" } }]
const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] })
const fileUser = (text: string, mediaType = "image/png"): Message => ({
  role: "user", content: [...(text ? [{ type: "text" as const, text }] : []), { type: "file", data: "bytes", mediaType }],
})
const calls = (...ids: string[]): Message => ({ role: "assistant", content: ids.map(toolCallId => ({
  type: "tool-call", toolCallId, toolName: "bash", input: "{}",
})) })
const results = (...ids: string[]): Message => ({ role: "tool", content: ids.map(toolCallId => ({
  type: "tool-result", toolCallId, toolName: "bash", output: { type: "text", value: `result ${toolCallId}` },
})) })
const opening = [user("original task")]
const round = [...opening, calls("call1"), results("call1")]

async function collect(stream: ReadableStream) {
  const values = []
  for await (const value of stream) values.push(value)
  return values
}

function fixture(cwd: string, rounds = [["call1"]]) {
  const router = new LaneRouter()
  const instructions = new InstructionDeliveryLedger()
  const events: string[] = []
  const prompts: PromptOptions[] = []
  const delivered: ToolResultRequest[] = []
  const session: ACPSession = { sessionId: "session", modes: { currentModeId: "agent", availableModes: [] },
    models: { currentModelId: "test-model", availableModels: [] } }
  let update: (value: SessionUpdate) => void = () => {}
  let complete!: (value: { stopReason: string }) => void
  let current = 0
  let outstanding = new Set(rounds[0])
  const route = () => { for (const callId of rounds[current]) router.route({ callId, toolName: "bash", args: {} }) }
  const ipc = { resolveToolResult: mock((value: ToolResultRequest) => {
    events.push(`result:${value.callId}`)
    delivered.push(value)
    if (!outstanding.delete(value.callId) || outstanding.size) return
    queueMicrotask(() => {
      current++
      if (current < rounds.length) { outstanding = new Set(rounds[current]); route() }
      else complete({ stopReason: "end_turn" })
    })
  }) } as unknown as IPCServer
  const client = {
    startedToolless: false,
    withEnsureClientLock: mock(async <T,>(fn: () => Promise<T>) => fn()),
    isRunning: mock(() => true),
    stop: mock(async () => {}),
    createSession: mock(async () => session),
    createSessionWithToolsPath: mock(async () => session),
    loadSession: mock(async () => session),
    prompt: mock((options: PromptOptions) => {
      prompts.push(options)
      update = options.onUpdate
      if (prompts.length > 1) return Promise.resolve({ stopReason: "end_turn" })
      return new Promise<{ stopReason: string }>(resolve => {
        complete = resolve
        options.signal?.addEventListener("abort", () => resolve({ stopReason: "cancelled" }), { once: true })
        route()
      })
    }),
    steer: mock(async (_session: string, text: string) => { events.push(`steer:${text}`); return true }),
    clearSteers: mock(async (_session: string) => {}),
    needsInstructions: instructions.needsInstructions.bind(instructions),
    openInstructionDelivery: instructions.open.bind(instructions),
    acknowledgeInstructionDelivery: instructions.acknowledge.bind(instructions),
    failInstructionDelivery: instructions.fail.bind(instructions),
    setModel: mock(async () => {}), setMode: mock(async () => {}), setEffort: mock(async () => {}),
    getMetadata: mock(() => undefined), getStderr: mock(() => ""),
    getCwd: mock(() => cwd), getAgentName: mock(() => "agent"),
    getToolsFilePath: mock(() => null), getIpcPort: mock(() => null), getIpcSecret: mock(() => null),
    getIPCServer: mock(() => ipc), getLaneRouter: mock(() => router),
    setPromptCallback: mock((_id: string, fn: typeof update) => { update = fn }),
    waitForToolsReady: mock(async () => {}), waitForSessionTools: mock(async () => true),
    getOrCreateToolsFilePath: mock(() => join(cwd, "tools.json")),
    createSessionToolsFilePath: mock(() => join(cwd, "session-tools.json")), removeSessionToolsFile: mock(() => {}),
  }
  const model = new KiroACPLanguageModel("test-model", { client: client as unknown as ACPClient, affinityPrompts: new Map(), stall: { afterMs: 0 } })
  const send = async (prompt: Prompt, target = model, headers: Options["headers"] = {}) => {
    const response = await target.doStream({ prompt, tools, headers: { "x-session-affinity": "conversation", ...headers } })
    const parts = await collect(response.stream)
    expect(parts.filter(value => value.type === "error")).toEqual([])
    return parts
  }
  return { model, client, prompts, delivered, events, send, update: (value: SessionUpdate) => update(value),
    open: () => send(opening), settle: () => complete({ stopReason: "end_turn" }) }
}

describe("mid-run steering", () => {
  let cwd: string
  let previous: string | undefined
  beforeEach(() => { previous = process.env.XDG_DATA_HOME; cwd = mkdtempSync(join(tmpdir(), "steering-")); process.env.XDG_DATA_HOME = cwd })
  afterEach(() => {
    if (previous === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = previous
    rmSync(cwd, { recursive: true, force: true })
  })

  test("steers each user message before sending any of several results unchanged", async () => {
    const h = fixture(cwd, [["call1", "call2"]])
    await h.open()
    await h.send([...opening, calls("call1", "call2"), results("call1", "call2"), user("first"), user("second")])
    expect(h.events).toEqual(["steer:first", "steer:second", "result:call1", "result:call2"])
    expect(h.delivered).toEqual(["call1", "call2"].map(callId => ({ callId, result: `result ${callId}`, isError: false })))
  })

  test("keeps result-only resumes unchanged", async () => {
    const h = fixture(cwd)
    await h.open()
    await h.send(round)
    expect(h.events).toEqual(["result:call1"])
    expect(h.delivered).toEqual([{ callId: "call1", result: "result call1", isError: false }])
  })

  test("ignores an assistant suffix when finding new user text", async () => {
    const h = fixture(cwd)
    await h.open()
    await h.send([...round, user("continue"), { role: "assistant", content: [{ type: "text", text: "MAX_STEPS: tools disabled" }] }])
    expect(h.events).toEqual(["steer:continue", "result:call1"])
  })

  test("steers before an interrupted tool's error result", async () => {
    const h = fixture(cwd)
    await h.open()
    const error: Message = { role: "tool", content: [{ type: "tool-result", toolCallId: "call1", toolName: "bash",
      output: { type: "error-text", value: "interrupted" } }] }
    await h.send([...opening, calls("call1"), error, user("new request")])
    expect(h.events).toEqual(["steer:new request", "result:call1"])
    expect(h.delivered).toEqual([{ callId: "call1", result: JSON.stringify({ type: "error-text", value: "interrupted" }), isError: false }])
  })

  test("does not mistake synthetic tool media for a user message", async () => {
    const h = fixture(cwd)
    await h.open()
    await h.send([...round, fileUser("Attached media from tool result:"), user("inspect it")])
    expect(h.client.steer).not.toHaveBeenCalled()
    expect(h.prompts[1].prompt).toContainEqual({ type: "text", text: "inspect it" })
    expect(h.prompts[1].prompt.filter(part => part.type === "image")).toHaveLength(1)
  })

  test("includes mid-run text, images and file placeholders in the image-result follow-up", async () => {
    const h = fixture(cwd)
    await h.open()
    const imageResult: Message = { role: "tool", content: [{ type: "tool-result", toolCallId: "call1", toolName: "bash",
      output: { type: "content", value: [{ type: "image-data", data: "tool-bytes", mediaType: "image/png" }] } }] }
    await h.send([...opening, calls("call1"), imageResult, user("inspect"), fileUser("and this"), fileUser("document", "text/plain")])
    expect(h.client.steer).not.toHaveBeenCalled()
    expect(h.prompts[1].prompt.slice(2)).toEqual([
      { type: "text", text: "inspect" }, { type: "text", text: "and this" },
      { type: "image", data: "bytes", mimeType: "image/png" },
      { type: "text", text: "document" }, { type: "text", text: "[File: text/plain]" },
    ])
  })

  test("uses the isolated subagent client for steering", async () => {
    const h = fixture(cwd)
    const parentClient = { ...h.client, clone: mock(() => h.client) } as unknown as ACPClient
    const parent = new KiroACPLanguageModel("test-model", { client: parentClient })
    const headers = { "x-parent-session-id": "parent" }
    await h.send(opening, parent, headers)
    await h.send([...round, user("child request")], parent, headers)
    expect(h.events).toEqual(["steer:child request", "result:call1"])
    await parent.shutdownSubClients()
  })
})

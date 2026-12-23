import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { KiroACPError, steeringInjectedContent, type ACPClient, type ACPSession, type PromptOptions, type SessionUpdate } from "../src/acp-client"
import { consumeLostPrompt } from "../src/client-failure"
import { SteeringLedger } from "../src/steering-ledger"
import { InstructionDeliveryLedger } from "../src/delivery-ledger"
import { LaneRouter } from "../src/lane-router"
import { deriveToolTimeLimits } from "../src/tool-time-limit"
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
  const injectionListeners = new Set<(sessionId: string, text: string) => void>()
  let complete!: (value: { stopReason: string }) => void
  let current = 0
  let startTools = true
  let outstanding = new Set(rounds[0])
  const expired = new Set<string>()
  const route = () => { for (const callId of rounds[current]) router.route({ callId, toolName: "bash", args: {} }) }
  const ipc = {
    hasPendingCall: mock((callId: string) => outstanding.has(callId) && !expired.has(callId)),
    hasRetiredCall: mock((callId: string) => expired.has(callId)),
    retireCall: mock((callId: string) => { expired.add(callId) }),
    getRetiredCallIds: mock(() => [...expired]),
    resolveToolResult: mock((value: ToolResultRequest) => {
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
    toolTimeLimits: deriveToolTimeLimits(),
    withEnsureClientLock: mock(async <T,>(fn: () => Promise<T>) => fn()),
    isRunning: mock(() => true),
    stop: mock(async () => {}),
    createSession: mock(async () => session),
    createSessionWithToolsPath: mock(async () => session),
    loadSession: mock(async () => session),
    prompt: mock((options: PromptOptions) => {
      prompts.push(options)
      // The real client notes here that the prompt was written.
      consumeLostPrompt(config.client, options.sessionId)
      update = options.onUpdate
      if (!startTools) return Promise.resolve({ stopReason: "end_turn" })
      startTools = false
      return new Promise<{ stopReason: string }>(resolve => {
        complete = resolve
        options.signal?.addEventListener("abort", () => resolve({ stopReason: "cancelled" }), { once: true })
        route()
      })
    }),
    steer: mock(async (_session: string, text: string) => { events.push(`steer:${text}`); return true }),
    clearSteers: mock(async (_session: string) => {}),
    onSteeringInjected: mock((fn: (sessionId: string, text: string) => void) => {
      injectionListeners.add(fn)
      return () => { injectionListeners.delete(fn) }
    }),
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
  const affinityPrompts = new Map<string, string[]>()
  const config = { client: client as unknown as ACPClient, affinityPrompts, stall: { afterMs: 0 } }
  const model = new KiroACPLanguageModel("test-model", config)
  const ledger = Reflect.get(model, "steeringLedger") as SteeringLedger
  const send = async (prompt: Prompt, target = model, headers: Options["headers"] = {}) => {
    const response = await target.doStream({ prompt, tools, headers: { "x-session-affinity": "conversation", ...headers } })
    const parts = await collect(response.stream)
    expect(parts.filter(value => value.type === "error")).toEqual([])
    return parts
  }
  return { model, client, prompts, delivered, events, send, ledger, config, update: (value: SessionUpdate) => {
    const text = steeringInjectedContent(value)
    if (text !== undefined) for (const listener of injectionListeners) listener("session", text)
    update(value)
  },
    open: () => send(opening), reopen: () => { startTools = true; current = 0; outstanding = new Set(rounds[0]); return send(opening) },
    settle: () => complete({ stopReason: "end_turn" }), expire: (callId: string) => expired.add(callId) }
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

  test("does not encode historical images without steering records", async () => {
    const h = fixture(cwd)
    await h.open()
    await h.send(round)
    const bytes = new Uint8Array([1, 2, 3])
    const image: Message = { role: "user", content: [{ type: "file", data: bytes, mediaType: "image/png" }] }
    const from = spyOn(Buffer, "from")
    try {
      await h.send([image, { role: "assistant", content: [{ type: "text", text: "seen" }] }, user("next")])
      expect(from.mock.calls.some(args => args[0] === bytes)).toBe(false)
      expect(h.ledger.entries("affinity:conversation")).toEqual([])
    } finally {
      from.mockRestore()
    }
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
    expect(h.delivered).toEqual([{ callId: "call1", result: "interrupted", isError: true }])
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

  const inject = (h: ReturnType<typeof fixture>, text: string) => h.update({
    sessionUpdate: "AgentExecutionSteeringInjected", messageId: "message", content: text,
  })
  const answer: Message = { role: "assistant", content: [{ type: "text", text: "done" }] }
  const query = (h: ReturnType<typeof fixture>) => h.prompts.at(-1)!.prompt

  test("does not repeat a steered message in later tool rounds", async () => {
    const h = fixture(cwd, [["call1"], ["call2"]])
    await h.open()
    await h.send([...round, user("continue")])
    inject(h, "continue")
    await h.ledger.steerMessages("affinity:conversation", [{ index: 3, text: "continue", textOnly: true }],
      h.config.client, "session", () => true)
    await h.send([...round, user("continue"), calls("call2"), results("call2")])
    expect(h.events).toEqual(["steer:continue", "result:call1", "result:call2"])
    expect(h.delivered).toHaveLength(2)
  })

  test("delivers identical text again at a new prompt index", async () => {
    const h = fixture(cwd, [["call1"], ["call2"]])
    await h.open()
    await h.send([...round, user("continue")])
    inject(h, "continue")
    await h.send([...round, user("continue"), calls("call2"), results("call2"), user("continue")])
    expect(h.events).toEqual(["steer:continue", "result:call1", "steer:continue", "result:call2"])
  })

  test("omits injected user messages from a later trailing user group", async () => {
    const h = fixture(cwd)
    await h.open()
    await h.send([...round, user("already injected")])
    inject(h, "already injected")
    await h.send([...round, user("already injected"), user("next request")])
    expect(query(h)).toEqual([{ type: "text", text: "next request" }])
    expect(h.client.clearSteers).not.toHaveBeenCalled()
  })

  test("clears unconfirmed steers and carries them before the next query once", async () => {
    const h = fixture(cwd)
    await h.open()
    await h.send([...round, user("not injected")])
    await h.send([...round, user("not injected"), answer, user("next request")])
    expect(h.client.clearSteers.mock.calls).toEqual([["session"]])
    expect(query(h)).toEqual([{ type: "text", text: "not injected\n\n---\n\nnext request" }])
    await h.send([...round, user("not injected"), answer, user("next request"), answer, user("last request")])
    expect(query(h)).toEqual([{ type: "text", text: "last request" }])
    expect(h.client.clearSteers).toHaveBeenCalledTimes(1)
  })

  test("does not carry an injection that arrives while clearing steers", async () => {
    const h = fixture(cwd)
    h.client.clearSteers.mockImplementation(async () => { inject(h, "confirmed during clear") })
    await h.open()
    await h.send([...round, user("confirmed during clear")])
    await h.send([...round, user("confirmed during clear"), user("next")])
    expect(query(h)).toEqual([{ type: "text", text: "next" }])
    expect(h.client.clearSteers).toHaveBeenCalledTimes(1)
  })

  for (const failure of [new KiroACPError("unknown session", -32602), new Error("clear failed")]) {
    test(`still carries user text when clearing fails: ${failure.message}`, async () => {
      const h = fixture(cwd)
      h.client.clearSteers.mockImplementation(async () => { throw failure })
      await h.open()
      await h.send([...round, user("keep me")])
      await h.send([...round, user("keep me"), answer, user("next")])
      expect(query(h)).toEqual([{ type: "text", text: "keep me\n\n---\n\nnext" }])
    })
  }

  for (const failure of [new Error("steer failed"), new KiroACPError("unsupported", -32601), false]) {
    test(`carries the first unaccepted steer and later messages in order: ${String(failure)}`, async () => {
      const h = fixture(cwd)
      h.client.steer.mockImplementation(async () => { if (failure instanceof Error) throw failure; return failure })
      await h.open()
      await h.send([...round, user("first"), user("second")])
      expect(h.client.steer).toHaveBeenCalledTimes(1)
      expect(h.delivered).toEqual([{ callId: "call1", result: "result call1", isError: false }])
      await h.send([...round, user("first"), user("second"), answer, user("next")])
      expect(query(h)).toEqual([{ type: "text", text: "first\n\n---\n\nsecond\n\n---\n\nnext" }])
      expect(h.client.clearSteers).toHaveBeenCalledTimes(failure instanceof Error && !(failure instanceof KiroACPError) ? 1 : 0)
    })
  }

  for (const duringClear of [false, true]) {
    test(`does not replay a timed-out steer injected ${duringClear ? "during clear" : "after the error"}`, async () => {
      const h = fixture(cwd)
      h.client.steer.mockImplementation(async () => { throw new Error("steer request timed out") })
      await h.open()
      await h.send([...round, user("possibly queued")])
      expect(h.ledger.entries("affinity:conversation")[0].state).toBe("steered")
      if (duringClear) h.client.clearSteers.mockImplementation(async () => { inject(h, "possibly queued") })
      else inject(h, "possibly queued")
      await h.send([...round, user("possibly queued"), answer, user("next")])
      expect(query(h)).toEqual([{ type: "text", text: "next" }])
      expect(h.client.clearSteers).toHaveBeenCalledTimes(duringClear ? 1 : 0)
    })
  }

  test("stops attempting steering on a client after method-not-found", async () => {
    const h = fixture(cwd, [["call1"], ["call2"]])
    h.client.steer.mockImplementation(async () => { throw new KiroACPError("unsupported", -32601) })
    await h.open()
    await h.send([...round, user("first")])
    await h.send([...round, user("first"), calls("call2"), results("call2"), user("second")])
    expect(h.client.steer).toHaveBeenCalledTimes(1)
    await h.send([...round, user("first"), calls("call2"), results("call2"), user("second"), answer, user("next")])
    expect(query(h)).toEqual([{ type: "text", text: "first\n\n---\n\nsecond\n\n---\n\nnext" }])
  })

  for (const [text, mediaType] of [["look", "image/png"], ["", "text/plain"], ["read", "application/pdf"]]) {
    test(`carries a non-text message and its successors: ${mediaType}, ${text || "file only"}`, async () => {
      const h = fixture(cwd)
      const message = fileUser(text, mediaType)
      await h.open()
      await h.send([...round, message, user("after attachment")])
      expect(h.client.steer).not.toHaveBeenCalled()
      await h.send([...round, message, user("after attachment"), answer, user("next")])
      const blocks = query(h)
      if (mediaType.startsWith("image/")) {
        expect(blocks).toContainEqual({ type: "image", data: "bytes", mimeType: mediaType })
        expect(blocks.filter(part => part.type === "text").map(part => part.text)).toEqual(["look", "---", "after attachment", "---", "next"])
      } else {
        expect(blocks).toEqual([{ type: "text", text: `${text ? text + "\n" : ""}[File: ${mediaType}]\n\n---\n\nafter attachment\n\n---\n\nnext` }])
      }
    })
  }

  test("carries user text rather than steering a matched but settled turn", async () => {
    const h = fixture(cwd)
    await h.open()
    const pending = (h.model as any).pendingTurns.get("session")
    h.settle()
    await new Promise(resolve => setTimeout(resolve, 0))
    ;(h.model as any).pendingTurns.set("session", pending)
    await h.send([...round, user("late message")])
    expect(h.client.steer).not.toHaveBeenCalled()
    await h.send([...round, user("late message"), answer, user("next")])
    expect(query(h)).toEqual([{ type: "text", text: "late message\n\n---\n\nnext" }])
  })

  test("shares carried messages between model instances", async () => {
    const h = fixture(cwd)
    h.client.steer.mockImplementation(async () => false)
    await h.open()
    await h.send([...round, user("carry across models")])
    const other = new KiroACPLanguageModel("test-model", h.config)
    await h.send([...round, user("carry across models"), answer, user("next")], other)
    expect(query(h)).toEqual([{ type: "text", text: "carry across models\n\n---\n\nnext" }])
    expect(h.client.onSteeringInjected).toHaveBeenCalledTimes(1)
  })

  test("carries a wrapped resume message when the next prompt contains bare text", async () => {
    const h = fixture(cwd)
    h.client.steer.mockImplementation(async () => false)
    await h.open()
    await h.send([...round, user("<system-reminder>\nThe user sent the following message:\nkeep this request\n\nPlease address this message and continue with your tasks.\n</system-reminder>")])
    await h.send([...round, user("keep this request"), answer, user("next")])
    expect(query(h)).toEqual([{ type: "text", text: "keep this request\n\n---\n\nnext" }])
    await h.send([...round, user("keep this request"), answer, user("next"), answer, user("last")])
    expect(query(h)).toEqual([{ type: "text", text: "last" }])
  })

  test.each([false, true])("carries user text once when a tool call is retired (settled: %s)", async (settled) => {
    const h = fixture(cwd)
    await h.open()
    h.expire("call1")
    h.update({ sessionUpdate: "agent_message_chunk", content: { text: "The tool hit the time limit." } })
    if (settled) {
      h.settle()
      await new Promise(resolve => setTimeout(resolve, 0))
    }
    expect(!!Reflect.get(h.model, "pendingTurns").get("session").settled).toBe(settled)
    const history = [...round, user("late message")]
    const sending = h.send(history)
    if (!settled) {
      await new Promise(resolve => setTimeout(resolve, 0))
      h.settle()
    }
    const parts = await sending
    expect(h.client.steer).not.toHaveBeenCalled()
    expect(h.delivered).toEqual([])
    expect(parts.filter(part => part.type === "text-delta").map(part => part.delta))
      .toEqual(["The tool hit the time limit."])
    expect(h.prompts).toHaveLength(1)
    await h.send([...history, answer, user("next")])
    expect(query(h)).toEqual([{ type: "text", text: "late message\n\n---\n\nnext" }])
    await h.send([...history, answer, user("next"), answer, user("last")])
    expect(query(h)).toEqual([{ type: "text", text: "last" }])
    expect(h.delivered).toEqual([])
  })

  for (const injected of [false, true]) {
    test(`renders ${injected ? "injected text as history" : "carried text only as the query"} when replaying in a new session`, async () => {
      const h = fixture(cwd)
      await h.open()
      await h.send([...round, user("unique user message")])
      if (injected) inject(h, "unique user message")
      h.client.loadSession.mockImplementation(async () => { throw new Error("session unavailable") })
      await h.send([...round, user("unique user message"), answer, user("next")])
      const text = query(h)[0].text!
      expect(text.split("unique user message")).toHaveLength(2)
      const [history, request] = text.split("</context>")
      if (injected) {
        expect(history).toContain("User: unique user message")
        expect(request).not.toContain("unique user message")
      } else {
        expect(history).not.toContain("unique user message")
        expect(request).toContain("unique user message\n\n---\n\nnext")
      }
    })
  }

  for (const newTask of [false, true]) {
    test(`resumes mid-turn replay after steering with ${newTask ? "a new task" : "no fresh query"}`, async () => {
      const h = fixture(cwd)
      await h.open()
      await h.send([...round, user("continue")])
      inject(h, "continue")
      h.client.loadSession.mockImplementation(async () => { throw new Error("session unavailable") })
      const history = [...round, user("continue"), answer,
        ...(newTask ? [user("new task")] : []), calls("other"), results("other")]
      await h.send(history)
      const text = query(h)[0].text!
      expect(text).toContain("User: continue")
      if (newTask) expect(text).toContain("User: new task")
      expect(text).toContain("result other")
      expect(text).toEndWith("Resume the conversation above: continue the task from where it left off. Do not start it over.")
      expect(text).not.toContain("Resume and act on the following message.")
    })
  }

  test("delivers identical input at the same index again after a revert", async () => {
    const h = fixture(cwd)
    await h.open()
    await h.send([...round, user("continue")])
    inject(h, "continue")
    await h.reopen()
    await h.send([...round, user("continue")])
    expect(h.client.steer).toHaveBeenCalledTimes(2)
    expect(h.client.steer.mock.calls).toEqual([["session", "continue"], ["session", "continue"]])
  })

  test("does not prepend a carried message removed by a revert", async () => {
    const h = fixture(cwd)
    h.client.steer.mockImplementation(async () => false)
    await h.open()
    await h.send([...round, user("removed message")])
    await h.send([user("replacement")])
    expect(query(h)).toEqual([{ type: "text", text: "replacement" }])
    expect(h.ledger.entries("affinity:conversation")).toEqual([])
  })

  test("does not request image-follow-up messages again on the next prompt", async () => {
    const h = fixture(cwd)
    await h.open()
    const imageResult: Message = { role: "tool", content: [{ type: "tool-result", toolCallId: "call1", toolName: "bash",
      output: { type: "content", value: [{ type: "image-data", data: "tool-bytes", mediaType: "image/png" }] } }] }
    const history = [...opening, calls("call1"), imageResult, user("look at this")]
    await h.send(history)
    await h.send([...history, user("next")])
    expect(query(h)).toEqual([{ type: "text", text: "next" }])
  })
})

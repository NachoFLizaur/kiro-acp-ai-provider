import { expect, spyOn } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { isolatedTests } from "./v3-contract-process"
import { v3Harness } from "./v3-fixtures"
import { deadline } from "./v3-call-fixture"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const test = isolatedTests(import.meta.url)
const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "query" }] }]
const tick = () => new Promise<void>(resolve => setImmediate(resolve))

test("unread tool payloads refuse at the 256 MiB ledger boundary", async () => {
  const h = v3Harness(), model = new KiroACPLanguageModel("model", { client: h.client }), abort = new AbortController()
  let pending: ReturnType<typeof spyOn> | undefined
  try {
    await h.client.start()
    pending = spyOn(h.client.getIPCServer()!, "hasPendingCall").mockReturnValue(true)
    const stream = Reflect.get(model, "createPromptStream").call(model, {
      sessionId: "session",
      promptAbort: abort,
      initialOutputCharCount: 0,
      streamSegment: 0,
      options: { prompt: [] },
      savePendingTurn() {}
    })
    const budget = Reflect.get(model, "outputBudgets").get(stream.readable)
    budget.toolBytes = 256 * 1024 * 1024 - 1
    stream.onToolCall({ callId: "tool", toolName: "echo", args: {} })
    stream.onUpdate({ sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage" } } })
    await tick()
    expect(abort.signal.aborted).toBe(true)
    await expect(stream.readable.getReader().read()).rejects.toThrow("output budget")
  } finally { pending?.mockRestore(); await h.dispose() }
})

for (const engine of ["v2", "v3"] as const) for (const count of [2000, 20000]) test(`${engine} delivers ${count} ordered chunks to a macrotask-paced reader`, async () => {
  const h = v3Harness({ engine }), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } }), failures: unknown[] = []
  const unhandled = (error: unknown) => { failures.push(error) }; process.on("unhandledRejection", unhandled)
  let send = () => {}
  h.handle((message, child) => {
    if (message.method !== "session/prompt") return
    send = () =>
      child.stdout.write(
        Array.from({ length: count }, (_, i) =>
          JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: `${i},` } } }
          })
        ).join("\n") +
        "\n" +
        JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } }) +
        "\n"
      )
    return true
  })
  try {
    const result = await model.doStream({ prompt }), got: string[] = [], errors: unknown[] = []
    const reading = (async () => {
      for await (const part of result.stream) {
        if (part.type === "text-delta") got.push(part.delta); if (part.type === "error") errors.push(part.error); await (count === 2000 ? new Promise(resolve => setTimeout(resolve, 1)) : tick())
      }
    })()
    send(); await reading; await tick()
    expect(got).toEqual(Array.from({ length: count }, (_, i) => `${i},`))
    expect(errors).toEqual([]); expect(failures).toEqual([])
    expect(h.processes[0]!.messages.some(message => message.method === "session/cancel")).toBe(false)
  } finally { await h.dispose(); process.off("unhandledRejection", unhandled) }
})

for (const engine of ["v2", "v3"] as const) test(`${engine} delivers five megabyte arguments to a slow tool reader`, async () => {
  const h = v3Harness({ engine }), input = { text: "x".repeat(5 * 1024 * 1024) }, failures: unknown[] = []
  const unhandled = (error: unknown) => { failures.push(error) }; process.on("unhandledRejection", unhandled)
  let pending: ReturnType<typeof spyOn> | undefined, ready: ReturnType<typeof spyOn> | undefined
  try {
    await h.client.start(); if (engine === "v2") ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(undefined)
    pending = spyOn(h.client.getIPCServer()!, "hasPendingCall").mockReturnValue(true)
    h.handle((message, child) => {
      if (message.method !== "session/prompt") return
      const lane = Reflect.get(model, "sessionToolsFiles").get(message.params.sessionId)
      h.client.getLaneRouter()!.route({ callId: "large", toolName: "echo", args: input, laneId: lane.filePath, ...(engine === "v3" ? { laneGeneration: lane.generation } : {}) })
      if (engine === "v3") child.notify("session/update", { sessionId: message.params.sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage" } } } })
      return true
    })
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } }), parts: any[] = []
    for await (const part of (await model.doStream({ prompt, tools: [{ type: "function", name: "echo", inputSchema: { type: "object" } }] })).stream) {
      parts.push(part); await new Promise(resolve => setTimeout(resolve, 1))
    }
    expect(parts.find(part => part.type === "tool-call")?.input).toBe(JSON.stringify(input)); expect(failures).toEqual([])
  } finally { pending?.mockRestore(); ready?.mockRestore(); await h.dispose(); process.off("unhandledRejection", unhandled) }
})

for (const engine of ["v2", "v3"] as const) test(`${engine} answers permission and another session while text delivery is backpressured`, async () => {
  const h = v3Harness({ engine }), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  let sid = "", promptId = 0
  h.handle((message, child) => {
    if (message.method === "session/cancel") { child.reply(promptId, { stopReason: "cancelled" }); return true }
    if (message.method !== "session/prompt") return
    if (sid) { child.reply(message.id, { stopReason: "end_turn" }); return true }
    sid = message.params.sessionId; promptId = message.id; return true
  })
  let result: Awaited<ReturnType<typeof model.doStream>> | undefined
  let ready: ReturnType<typeof spyOn> | undefined
  try {
    await h.client.start()
    if (engine === "v2") ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(undefined)
    result = await model.doStream({ prompt, tools: [{ type: "function", name: "echo", inputSchema: { type: "object" } }] })
    const child = h.processes[0]!, own = Reflect.get(h.client, "sessionMcpEntries").get(sid)[0].name
    child.stdout.write(
      Array.from({ length: 5000 }, () =>
        JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { text: "x".repeat(256) } } } })
      ).join("\n") + "\n"
    )
    let answered!: () => void
    const answer = new Promise<void>(resolve => { answered = resolve }), handle = child.stdin.on.bind(child.stdin)
    const response = (chunk: Buffer) => { for (const line of chunk.toString().trim().split("\n")) if (JSON.parse(line).id === 900) answered() }
    handle("data", response)
    try {
      const start = Date.now()
      child.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 900,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { toolCallId: "permission", title: `@${own}/echo` },
            options: [
              { optionId: "accept", kind: "allow_once" },
              { optionId: "reject", kind: "reject_once" }
            ],
            _meta: engine === "v3" ? { kiro: { mcpTool: { identity: { serverName: own } } } } : { mcpToolIdentity: { serverName: own } } } }) + "\n")
      await deadline(answer, 1000)
      expect(Date.now() - start).toBeLessThan(1000)
      expect(child.messages.find(message => message.id === 900)?.result).toEqual({ outcome: { outcome: "selected", optionId: "accept" } })
      expect(Reflect.get(model, "outputBudgets").get(result.stream).bytes).toBeGreaterThan(256 * 1024)
      const second = await deadline(h.client.createSession(), 1000)
      expect((await deadline(h.client.prompt({ sessionId: second.sessionId, prompt: [], onUpdate() {} }), 1000)).stopReason).toBe("end_turn")
    } finally { child.stdin.off("data", response) }
  } finally { await result?.stream.cancel().catch(() => {}); ready?.mockRestore(); await h.dispose() }
})

for (const engine of ["v2", "v3"] as const) test(`${engine} stopped output stays byte bounded and fails without an unhandled rejection`, async () => {
  const h = v3Harness({ engine }), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } }), failures: unknown[] = []
  const unhandled = (error: unknown) => { failures.push(error) }; process.on("unhandledRejection", unhandled)
  let sid = "", id = 0
  h.handle((message, child) => {
    if (message.method === "session/prompt") {
      sid = message.params.sessionId; id = message.id; return true
    }; if (message.method === "session/cancel") {
      child.reply(id, { stopReason: "cancelled" }); return true
    }
  })
  try {
    const result = await model.doStream({ prompt })
    for (let i = 0; i < 20; i++) h.processes[0]!.notify("session/update", { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { text: "x".repeat(1024 * 1024) } } })
    for (let i = 0; i < 100 && !h.processes[0]!.messages.some(message => message.method === "session/cancel"); i++) await tick()
    await tick(); await tick()
    const budget = Reflect.get(model, "outputBudgets").get(result.stream)
    expect(budget.peakBytes).toBeLessThanOrEqual(16 * 1024 * 1024)
    await expect(result.stream.getReader().read()).rejects.toThrow("output budget")
    expect(h.processes[0]!.messages.some(message => message.method === "session/cancel")).toBe(true)
    expect(failures).toEqual([])
  } finally { await h.dispose(); process.off("unhandledRejection", unhandled) }
})

test("malformed ACP JSON is counted and logged without retaining its contents", async () => {
  const h = v3Harness(), old = process.env.KIRO_ACP_DEBUG_FILE, file = join(h.cwd, "acp-debug.jsonl")
  process.env.KIRO_ACP_DEBUG_FILE = file
  try {
    await h.client.start()
    h.processes[0]!.stdout.write("not-json-private-body\n")
    expect(Reflect.get(h.client, "invalidFrameCount")).toBe(1)
    const log = readFileSync(file, "utf8")
    expect(JSON.parse(log)).toEqual({ event: "acp-invalid-json", count: 1, bytes: 21 })
    expect(log).not.toContain("private-body")
  } finally { if (old === undefined) delete process.env.KIRO_ACP_DEBUG_FILE; else process.env.KIRO_ACP_DEBUG_FILE = old; await h.dispose() }
})

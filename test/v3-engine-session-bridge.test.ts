import { expect, spyOn, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { persistSession } from "../src/session-storage"
import { inlineAgentId } from "../src/kiro-engine"
import { v3Harness } from "./v3-fixtures"

test("two fresh v3 turns retain one session bridge and advance its tools-file generation", async () => {
  const h = v3Harness(), snapshots: any[] = []
  try {
    await h.client.start()
    h.handle((m, p) => {
      if (m.method !== "session/prompt") return
      const entry = Reflect.get(h.client, "sessionMcpEntries").get(m.params.sessionId)[0]
      const path = entry.args[entry.args.indexOf("--tools") + 1]
      snapshots.push({ path, file: JSON.parse(readFileSync(path, "utf8")), server: entry.name })
      p.reply(m.id, { stopReason: "end_turn" })
      return true
    })
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    for (let turn = 1; turn <= 2; turn++) {
      const result = await model.doStream({ headers: { "x-session-affinity": "stable" },
        prompt: [{ role: "user", content: [{ type: "text", text: `turn ${turn}` }] }],
        tools: [{ type: "function", name: "echo", description: `turn ${turn}`, inputSchema: { type: "object", properties: {} } }],
      })
      for await (const part of result.stream) expect(part.type).not.toBe("error")
    }
    expect(snapshots).toHaveLength(2)
    expect(snapshots[0].path).toBe(snapshots[1].path)
    expect(snapshots[0].server).toBe(snapshots[1].server)
    expect(snapshots.map(snapshot => snapshot.file.tools[0].description)).toEqual(["turn 1", "turn 2"])
    for (const snapshot of snapshots) {
      expect(snapshot.file.refreshOnCall).toBe(true)
      expect(snapshot.file.laneGeneration).toMatch(/^[a-f0-9]{32}$/)
    }
    expect(snapshots[0].file.laneGeneration).not.toBe(snapshots[1].file.laneGeneration)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/new" && m.params.mcpServers.length)).toHaveLength(1)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/load")).toEqual([])
  } finally { await h.dispose() }
})

test("direct v3 loads refresh the retained path without replacing the bridge binding", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const first = h.client.createSessionToolsFilePath("first"), second = h.client.createSessionToolsFilePath("second")
    writeFileSync(first, JSON.stringify({ tools: [{ name: "before" }], refreshOnCall: true, laneGeneration: "first" }))
    writeFileSync(second, JSON.stringify({ tools: [{ name: "after" }], refreshOnCall: true, laneGeneration: "second" }))
    const session = await h.client.createSessionWithToolsPath(first)
    const binding = Reflect.get(h.client, "sessionMcpEntries").get(session.sessionId)
    await h.client.loadSession(session.sessionId, second)
    expect(Reflect.get(h.client, "sessionMcpEntries").get(session.sessionId)).toEqual(binding)
    expect(h.client.getSessionToolsFilePath(session.sessionId)).toBe(first)
    expect(JSON.parse(readFileSync(first, "utf8"))).toEqual(JSON.parse(readFileSync(second, "utf8")))
    expect(h.processes[0]!.messages.find(m => m.method === "session/load").params.mcpServers).toEqual(binding)
  } finally { await h.dispose() }
})

test("a busy v3 session refuses load before modifying its retained definitions", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const first = h.client.createSessionToolsFilePath("first"), second = h.client.createSessionToolsFilePath("second")
    writeFileSync(first, "before"); writeFileSync(second, "after")
    const session = await h.client.createSessionWithToolsPath(first)
    h.handle(m => m.method === "session/prompt")
    const running = h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })
    await expect(h.client.loadSession(session.sessionId, second)).rejects.toThrow("Prompt already in progress")
    expect(readFileSync(first, "utf8")).toBe("before")
    expect(h.processes[0]!.messages.filter(m => m.method === "session/load")).toEqual([])
    h.processes[0]!.reply(h.processes[0]!.messages.find(m => m.method === "session/prompt").id, { stopReason: "end_turn" })
    await running
  } finally { await h.dispose() }
})

test("two host-tool continuations reuse the bridge but not an old turn generation", async () => {
  const h = v3Harness(), snapshots: any[] = []
  let pending: ReturnType<typeof spyOn> | undefined, resolve: ReturnType<typeof spyOn> | undefined
  let promptId = 0, turn = 0
  try {
    await h.client.start()
    pending = spyOn(h.client.getIPCServer()!, "hasPendingCall").mockReturnValue(true)
    resolve = spyOn(h.client.getIPCServer()!, "resolveToolResult").mockImplementation(result => {
      const sessionId = snapshots.at(-1).sessionId
      h.processes[0]!.notify("session/update", { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: result.result } } })
      h.processes[0]!.reply(promptId, { stopReason: "end_turn" })
    })
    h.handle((m, p) => {
      if (m.method === "session/prompt") {
        promptId = m.id; turn++
        const bridge = Reflect.get(h.client, "sessionMcpEntries").get(m.params.sessionId)[0]
        const path = bridge.args[bridge.args.indexOf("--tools") + 1]
        const file = JSON.parse(readFileSync(path, "utf8"))
        snapshots.push({ path, file, sessionId: m.params.sessionId })
        p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 100 + turn, method: "session/request_permission", params: {
            sessionId: m.params.sessionId, toolCall: { toolCallId: `call-${turn}` }, options: [{ optionId: "accept", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }],
            _meta: { kiro: { mcpTool: { identity: { serverName: bridge.name } } } },
          } }) + "\n")
        return true
      }
      if (m.result?.outcome) {
        expect(m.result.outcome.optionId).toBe("accept")
        const snapshot = snapshots.at(-1)
        h.client.getLaneRouter()!.route({ callId: `call-${turn}`, toolName: "echo", args: { turn }, laneId: snapshot.path, laneGeneration: snapshot.file.laneGeneration })
        return true
      }
    })
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    for (let index = 1; index <= 2; index++) {
      const prompt: any[] = [{ role: "user", content: [{ type: "text", text: `turn ${index}` }] }]
      const options = {
        headers: { "x-session-affinity": "tools" },
        tools: [{ type: "function" as const, name: "echo", description: `turn ${index}`, inputSchema: { type: "object" as const, properties: {} } }]
      }
      const parts: any[] = []
      for await (const part of (await model.doStream({ ...options, prompt })).stream) parts.push(part)
      expect(parts.some(part => part.type === "tool-call" && part.toolCallId === `call-${index}`)).toBe(true)
      prompt.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: `call-${index}`, toolName: "echo", input: { turn: index } }] })
      prompt.push({ role: "tool", content: [{ type: "tool-result", toolCallId: `call-${index}`, toolName: "echo", output: { type: "text", value: "done" } }] })
      for await (const part of (await model.doStream({ ...options, prompt })).stream) expect(part.type).not.toBe("error")
    }
    expect(snapshots).toHaveLength(2)
    expect(snapshots[0].path).toBe(snapshots[1].path)
    expect(snapshots[0].file.laneGeneration).not.toBe(snapshots[1].file.laneGeneration)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/load")).toEqual([])
  } finally { pending?.mockRestore(); resolve?.mockRestore(); await h.dispose() }
}, 10_000)

test("a refused saved-session load cannot lend its prepared bridge path to a replacement", async () => {
  const h = v3Harness()
  let refusedPath = "", replacementPath = ""
  try {
    await h.client.start()
    persistSession(h.cwd, "saved", "recover", inlineAgentId(h.client.getOptions()), "v3")
    h.handle((m, p) => {
      if (m.method === "session/load") {
        const bridge = m.params.mcpServers[0]
        refusedPath = bridge.args[bridge.args.indexOf("--tools") + 1]
        p.error(m.id, -32000, "Session not found")
        return true
      }
      if (m.method === "session/prompt") {
        const bridge = Reflect.get(h.client, "sessionMcpEntries").get(m.params.sessionId)[0]
        replacementPath = bridge.args[bridge.args.indexOf("--tools") + 1]
      }
    })
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    const result = await model.doStream({ headers: { "x-session-affinity": "recover" }, tools: [{ type: "function", name: "echo", inputSchema: { type: "object", properties: {} } }],
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    })
    for await (const part of result.stream) expect(part.type).not.toBe("error")
    expect(refusedPath).not.toBe("")
    expect(replacementPath).not.toBe("")
    expect(replacementPath).not.toBe(refusedPath)
  } finally { await h.dispose() }
})

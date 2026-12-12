import { expect, spyOn, test } from "bun:test"
import { readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { createIPCServer } from "../src/ipc-server"
import { v3Harness } from "./v3-fixtures"

for (const signal of ["mode", "silent"]) for (const endpoint of ["http", "public"]) for (const timing of ["before", "after-resolution"]) test(`IPC ${endpoint} results check ${signal} owner admission ${timing}`, async () => {
  const h = v3Harness()
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  let pending: Promise<Response> | undefined
  let settle: ReturnType<typeof spyOn> | undefined
  try {
    h.handle((m, p) => {
      if (m.method !== "session/prompt") return
      const path = Reflect.get(h.client, "sessionBridgePaths").get(m.params.sessionId)
      const generation = JSON.parse(readFileSync(path, "utf8")).laneGeneration
      p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "guarded", toolName: "echo", rawInput: {} } })
      p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 1 } } } })
      const ipc = h.client.getIPCServer()!
      pending = fetch(`http://127.0.0.1:${ipc.getPort()}/tool/pending`, { method: "POST", headers: { authorization: `Bearer ${ipc.getSecret()}` },
        body: JSON.stringify({ callId: "guarded", toolName: "echo", args: {}, laneId: path, laneGeneration: generation }) })
      return true
    })
    const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, stall: { afterMs: 0 } })
    const parts: any[] = []
    for await (const part of (await model.doStream({ headers: { "x-session-affinity": "ipc-admission" },
      tools: [{ type: "function", name: "echo", inputSchema: { type: "object" } }],
      prompt: [{ role: "user", content: [{ type: "text", text: "echo" }] }],
    })).stream) parts.push(part)
    expect(parts.some(part => part.type === "tool-call" && part.toolCallId === "guarded")).toBe(true)
    const ipc = h.client.getIPCServer()!
    const agent = join(h.cwd, ".kiro", "agents", `${h.client.getAgentName()}.json`)
    const sessionId = h.processes[0]!.messages.find(m => m.method === "session/prompt").params.sessionId
    const loseMode = () => {
      if (signal === "silent") writeFileSync(agent, JSON.stringify({ ...JSON.parse(readFileSync(agent, "utf8")), prompt: "silently edited" }))
      else {
        unlinkSync(agent)
        h.processes[0]!.notify("session/update", { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
      }
    }
    if (timing === "before") loseMode()
    else {
      const original = ipc.resolveToolResult.bind(ipc)
      settle = spyOn(ipc, "resolveToolResult").mockImplementation(request => { original(request); loseMode() })
    }
    const result = { callId: "guarded", result: "must not reach bridge" }
    if (endpoint === "http") {
      const response = await fetch(`http://127.0.0.1:${ipc.getPort()}/tool/result`, { method: "POST", headers: { authorization: `Bearer ${ipc.getSecret()}` }, body: JSON.stringify(result) })
      expect(response.status).toBe(timing === "before" && signal === "mode" ? 404 : 200)
    } else ipc.resolveToolResult(result)
    expect(await (await pending!).json()).toMatchObject({ status: "error", code: "TOOL_CANCELLED" })
    expect(ipc.hasRetiredCall("guarded")).toBe(true)
  } finally { settle?.mockRestore(); ready.mockRestore(); await h.dispose(); await pending?.catch(() => {}) }
})

for (const settlement of ["cancel", "error"]) test(`owner refusal still permits ${settlement} settlement`, async () => {
  let checks = 0, allowed = true
  const ipc = createIPCServer({ canDeliverResult: () => { checks++; return allowed } })
  await ipc.start()
  ipc.getLaneRouter().register("session", call => {
    allowed = false
    if (settlement === "cancel") ipc.cancelToolCall(call.callId)
    else ipc.resolveToolResult({ callId: call.callId, result: "host error", isError: true })
  }, "lane", "turn")
  try {
    const response = await fetch(`http://127.0.0.1:${ipc.getPort()}/tool/pending`, { method: "POST", headers: { authorization: `Bearer ${ipc.getSecret()}` },
      body: JSON.stringify({ callId: "failure", toolName: "echo", laneId: "lane", laneGeneration: "turn" }) })
    expect(await response.json()).toMatchObject(settlement === "cancel" ? { status: "error", code: "TOOL_CANCELLED" } : { status: "error", error: "host error" })
    expect(checks).toBe(1)
  } finally { await ipc.stop() }
})

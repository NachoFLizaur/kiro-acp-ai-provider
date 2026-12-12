import { expect, spyOn, test } from "bun:test"
import { readFileSync } from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Harness } from "./v3-fixtures"

for (const state of ["closed", "unsafe", "settled"]) for (const reset of [false, true]) test(`retained tool history recovers after ${state}, reset=${reset}`, async () => {
  const h = v3Harness()
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  let pending: Promise<Response> | undefined
  let promptId = 0, previous = ""
  let resolve: ReturnType<typeof spyOn> | undefined
  try {
    h.handle((m, p) => {
      if (m.method !== "session/prompt" || promptId) return
      promptId = m.id
      previous = m.params.sessionId
      const path = Reflect.get(h.client, "sessionBridgePaths").get(previous)
      const generation = JSON.parse(readFileSync(path, "utf8")).laneGeneration
      p.notify("session/update", { sessionId: previous, update: { sessionUpdate: "tool_call", toolCallId: "A", toolName: "echo", rawInput: {} } })
      p.notify("session/update", { sessionId: previous, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 1 } } } })
      const ipc = h.client.getIPCServer()!
      pending = fetch(`http://127.0.0.1:${ipc.getPort()}/tool/pending`, { method: "POST", headers: { authorization: `Bearer ${ipc.getSecret()}` },
        body: JSON.stringify({ callId: "A", toolName: "echo", args: {}, laneId: path, laneGeneration: generation }) })
      return true
    })
    const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, stall: { afterMs: 0 } })
    const options = { headers: { "x-session-affinity": "retained" }, tools: [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }] }
    const history: any[] = [{ role: "user", content: [{ type: "text", text: "Remember zebra42 and call echo" }] }]
    const first: any[] = []
    for await (const part of (await model.doStream({ ...options, prompt: history })).stream) first.push(part)
    expect(first.some(part => part.type === "tool-call" && part.toolCallId === "A")).toBe(true)
    const ipc = h.client.getIPCServer()!
    expect(ipc.cancelToolCall("A")).toBe(true)
    expect(await (await pending!).json()).toMatchObject({ status: "error", code: "TOOL_CANCELLED" })
    h.processes[0]!.reply(promptId, { stopReason: "end_turn" })
    for (let i = 0; i < 20 && !Reflect.get(model, "pendingTurns").get(previous)?.settled; i++) await new Promise<void>(done => setImmediate(done))
    expect(Reflect.get(model, "pendingTurns").get(previous)?.settled).toBeDefined()
    if (state === "closed") await h.client.closeSession(previous)
    if (state === "unsafe") h.processes[0]!.notify("session/update", { sessionId: previous, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
    resolve = spyOn(ipc, "resolveToolResult")
    history.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: "A", toolName: "echo", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "A", toolName: "echo", output: { type: "text", value: "A-result" } }] })
    for (let turn = 0; turn < 2; turn++) {
      history.push({ role: "user", content: [{ type: "text", text: `continue ${turn}` }] })
      for await (const part of (await model.doStream({ ...options, headers: { ...options.headers, ...(reset ? { "x-session-reset": "true" } : {}) }, prompt: history })).stream) expect(part.type).not.toBe("error")
    }
    expect(Reflect.get(model, "pendingTurns").has(previous)).toBe(false)
    expect(h.client.getResidentSession(previous)).toBeUndefined()
    expect(resolve).not.toHaveBeenCalled()
    const prompts = h.processes[0]!.messages.filter(m => m.method === "session/prompt")
    expect(prompts).toHaveLength(3)
    expect(prompts.slice(1).every(m => m.params.sessionId !== previous)).toBe(true)
    expect(JSON.stringify(prompts[1].params.prompt)).toContain("zebra42")
    expect(JSON.stringify(prompts[1].params.prompt)).toContain("A-result")
    expect(h.client.sessionUsable(prompts.at(-1).params.sessionId, "tool")).toBe(true)
  } finally { resolve?.mockRestore(); ready.mockRestore(); await h.dispose(); await pending?.catch(() => {}) }
})

import { expect, spyOn, test } from "bun:test"
import { readFileSync } from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { failureFixture } from "./v3-failure-fixtures"

for (const state of ["forgotten", "replacement"]) test(`retirement during steering cannot deliver into a ${state} session`, async () => {
  const h = failureFixture({ engine: "v3" })
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  let releaseSteering = () => {}
  let pending: Promise<Response> | undefined
  let restore = () => {}
  try {
    await h.client.start()
    const ipc = h.client.getIPCServer()!
    const resolve = spyOn(ipc, "resolveToolResult")
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    let sessionId = ""
    h.handle((m, p) => {
      if (m.method !== "session/prompt") return
      sessionId = m.params.sessionId
      const path = Reflect.get(h.client, "sessionBridgePaths").get(sessionId)
      const generation = JSON.parse(readFileSync(path, "utf8")).laneGeneration
      p.notify("session/update", { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "call", toolName: "echo", rawInput: {} } })
      p.notify("session/update", { sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 1 } } } })
      pending = fetch(`http://127.0.0.1:${ipc.getPort()}/tool/pending`, { method: "POST", headers: { authorization: `Bearer ${ipc.getSecret()}` },
        body: JSON.stringify({ callId: "call", toolName: "echo", args: {}, laneId: path, laneGeneration: generation }) })
      return true
    })
    const prompt: any[] = [{ role: "user", content: [{ type: "text", text: "echo" }] }]
    const options = { headers: { "x-session-affinity": "retired" }, tools: [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }] }
    for await (const _part of (await model.doStream({ ...options, prompt })).stream) {}
    prompt.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: "call", toolName: "echo", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "call", toolName: "echo", output: { type: "text", value: "done" } }] })
    let entered!: () => void
    const entering = new Promise<void>(resolve => { entered = resolve })
    const steer = spyOn(Reflect.get(model, "steeringLedger"), "steerMessages").mockImplementation(async () => {
      entered()
      await new Promise<void>(resolve => { releaseSteering = resolve })
    })
    restore = () => { steer.mockRestore(); resolve.mockRestore() }
    const resuming = model.doStream({ ...options, prompt })
    await entering
    await h.client.closeSession(sessionId)
    if (state === "replacement") await h.client.createSession()
    releaseSteering()
    const result = await resuming.catch(error => error)
    if (result?.stream) for await (const _part of result.stream) {}
    expect(resolve).not.toHaveBeenCalled()
    expect(ipc.hasRetiredCall("call")).toBe(true)
    expect(await (await pending!).json()).toMatchObject({ status: "error", code: "TOOL_CANCELLED" })
  } finally { releaseSteering(); restore(); ready.mockRestore(); await h.dispose(); await pending?.catch(() => {}) }
})

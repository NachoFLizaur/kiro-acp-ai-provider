import { expect, spyOn, test } from "bun:test"
import { readFileSync } from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { failureFixture } from "./v3-failure-fixtures"

test("held-session recovery delivers replacement tools with their real IPC ownership", async () => {
  const h = failureFixture({ engine: "v3" })
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  let pending: Promise<any> | undefined
  let settled = false
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    if (m.params.sessionId === "saved") {
      p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "Session held elsewhere", data: { errorType: "SessionHeldElsewhereError" } } }) + "\n")
      return true
    }
    const sessionId = m.params.sessionId, ipc = h.client.getIPCServer()!
    const path = Reflect.get(h.client, "sessionBridgePaths").get(sessionId)
    const generation = JSON.parse(readFileSync(path, "utf8")).laneGeneration
    p.notify("session/update", { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "replacement-call", toolName: "echo", rawInput: {} } })
    p.notify("session/update", { sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 1 } } } })
    pending = fetch(`http://127.0.0.1:${ipc.getPort()}/tool/pending`, { method: "POST", headers: { authorization: `Bearer ${ipc.getSecret()}` },
      body: JSON.stringify({ callId: "replacement-call", toolName: "echo", args: {}, laneId: path, laneGeneration: generation }) }).then(response => response.json()).then(body => {
        settled = true
        if (body.status === "success") p.reply(m.id, { stopReason: "end_turn" })
        return body
      })
    return true
  })
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, sessionId: "saved", stall: { afterMs: 0 } })
    const options = { headers: { "x-session-affinity": "held-tools" }, tools: [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }] }
    const prompt: any[] = [{ role: "user", content: [{ type: "text", text: "call echo" }] }]
    const parts: any[] = []
    for await (const part of (await model.doStream({ ...options, prompt })).stream) parts.push(part)
    expect(parts.filter(part => part.type === "tool-call")).toHaveLength(1)
    expect(parts.filter(part => part.type === "error")).toHaveLength(0)
    expect(h.client.getIPCServer()!.hasPendingCall("replacement-call")).toBe(true)
    expect(settled).toBe(false)
    prompt.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: "replacement-call", toolName: "echo", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "replacement-call", toolName: "echo", output: { type: "text", value: "replacement-result" } }] })
    for await (const part of (await model.doStream({ ...options, prompt })).stream) expect(part.type).not.toBe("error")
    expect(await pending).toMatchObject({ status: "success", result: "replacement-result" })
  } finally { ready.mockRestore(); await h.dispose(); await pending?.catch(() => {}) }
})

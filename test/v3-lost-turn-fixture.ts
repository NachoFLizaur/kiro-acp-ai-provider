import { readFileSync } from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Harness } from "./v3-fixtures"
import { deadline } from "./v3-call-fixture"
import type { TurnRegistry } from "../src/turn-registry"

export async function lostTurnFixture(
  requestHeaders: Record<string, string> = { "x-session-affinity": "lost-conversation", "x-opencode-session-id": "host" },
  turns?: TurnRegistry,
  initialHistory?: any[]
) {
  const h = v3Harness()
  let held: Promise<Response> | undefined, previous = "", promptId = 0
  const tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]
  const headers = requestHeaders
  const history: any[] = initialHistory ? structuredClone(initialHistory) : [{ role: "user", content: [{ type: "text", text: "Remember zebra42 and call echo" }] }]
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    if (previous) {
      p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "recovered zebra42" } } })
      p.reply(m.id, { stopReason: "end_turn" }); return true
    }
    previous = m.params.sessionId; promptId = m.id
    const binding = Reflect.get(h.client, "sessionMcpEntries").get(previous)[0]
    const path = binding.args[binding.args.indexOf("--tools") + 1], file = JSON.parse(readFileSync(path, "utf8")), ipc = h.client.getIPCServer()!
    p.notify("session/update", {
      sessionId: previous,
      update: { sessionUpdate: "tool_call", toolCallId: "kiro-call", toolName: "echo", rawInput: { key: "value" }, _meta: { kiro: { serverName: binding.name } } }
    })
    p.notify("session/update", { sessionId: previous, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 1 } } } })
    held = fetch(`http://127.0.0.1:${ipc.getPort()}/tool/pending`, {
      method: "POST",
      headers: { authorization: `Bearer ${ipc.getSecret()}` },
      body: JSON.stringify({ callId: "host-call", toolName: "echo", args: { key: "value" }, laneId: path, laneGeneration: file.laneGeneration })
    })
    return true
  })
  const model = new KiroACPLanguageModel("model", { client: h.client, turns, contextWindow: 10000, stall: { afterMs: 0 } })
  const first: any[] = []
  for await (const part of (await model.doStream({ tools, headers, prompt: history })).stream) first.push(part)
  history.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: "host-call", toolName: "echo", input: { key: "value" } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "host-call", toolName: "echo", output: { type: "text", value: "HOST_RESULT" } }] })
  return { ...h, model, first, previous, promptId, tools, headers, history,
    async held() { return (await deadline(held!)).json() },
    async dispose() { await h.dispose(); await held?.catch(() => {}) },
  }
}

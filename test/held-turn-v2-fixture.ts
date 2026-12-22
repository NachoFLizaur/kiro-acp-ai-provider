import { spyOn } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { TurnRegistry } from "../src/turn-registry"
import { failureFixture } from "./failure-fixtures"

/** A v2 turn whose process dies while the host runs its tool call. */
export async function heldTurnV2(task: string, contextWindow = 10_000, loadable = true) {
  const h = failureFixture(), turns = new TurnRegistry()
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true as never)
  let held: Promise<Response> | undefined, previous = ""
  h.handle((m, p) => {
    if (m.method === "session/load") {
      if (loadable) p.reply(m.id, {
        sessionId: m.params.sessionId,
        modes: { currentModeId: h.client.getAgentName(), availableModes: [p.mode] },
        models: { currentModelId: "model", availableModels: [] }
      })
      else p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "Session not found" } }) + "\n")
      return true
    }
    if (m.method !== "session/prompt" || previous) return
    previous = m.params.sessionId
    const args: string[] = Reflect.get(h.client, "sessionMcpEntries").get(previous)[0].args, ipc = h.client.getIPCServer()!
    p.notify("session/update", { sessionId: previous, update: { sessionUpdate: "tool_call", toolCallId: "kiro-call", toolName: "echo", rawInput: {} } })
    held = fetch(`http://127.0.0.1:${ipc.getPort()}/tool/pending`, {
      method: "POST",
      headers: { authorization: `Bearer ${ipc.getSecret()}` },
      body: JSON.stringify({ callId: "host-call", toolName: "echo", args: {}, laneId: args[args.indexOf("--tools") + 1] })
    })
    return true
  })
  const createModel = () => new KiroACPLanguageModel("model", { client: h.client, turns, contextWindow, stall: { afterMs: 0 } })
  const model = createModel()
  const tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]
  const headers = { "x-session-affinity": "lost-conversation", "x-opencode-session-id": "host" }
  const history: any[] = [{ role: "user", content: [{ type: "text", text: task }] }]
  for await (const _ of (await model.doStream({ tools, headers, prompt: history })).stream) {}
  history.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: "host-call", toolName: "echo", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "host-call", toolName: "echo", output: { type: "text", value: "HOST_RESULT" } }] })
  h.processes[0].stdout.end()
  h.processes[0].emit("exit", null, "SIGKILL"); h.processes[0].emit("close", null, "SIGKILL")
  await (await held!).json()
  await new Promise(resolve => setTimeout(resolve, 10))
  return { ...h, turns, model, createModel, previous, tools, headers, history, async dispose() { ready.mockRestore(); await h.dispose() } }
}

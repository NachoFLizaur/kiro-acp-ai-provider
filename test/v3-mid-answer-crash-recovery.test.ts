import { expect } from "bun:test"
import { readFileSync } from "node:fs"
import { KiroACPLanguageModel } from "../src/index"
import { isolatedTests } from "./v3-contract-process"
import { v3Harness } from "./v3-fixtures"

const test = isolatedTests(import.meta.url)
for (const restart of ["healthy", "unavailable"] as const) test(`a v3 mid-answer process exit surfaces an error and the next request handles a ${restart} restart`, async () => {
  const h = v3Harness(), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  const headers = { "x-session-affinity": "crash" }, tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]
  let prompts = 0, held: Promise<Response> | undefined
  h.handle((m, p) => {
    if (m.method === "initialize" && h.processes.length > 1 && restart === "unavailable") { p.error(m.id, -32000, "restart unavailable"); return true }
    if (m.method !== "session/prompt") return
    if (++prompts === 1) {
      p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "partial reply" } } })
      return true
    }
    const binding = Reflect.get(h.client, "sessionMcpEntries").get(m.params.sessionId)[0], path = binding.args[binding.args.indexOf("--tools") + 1]
    const generation = JSON.parse(readFileSync(path, "utf8")).laneGeneration, server = h.client.getIPCServer()!
    p.notify("session/update", {
      sessionId: m.params.sessionId,
      update: { sessionUpdate: "tool_call", toolCallId: "native-after", toolName: "echo", rawInput: {}, _meta: { kiro: { serverName: binding.name } } }
    })
    p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 1 } } } })
    held = fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.getSecret()}` },
      body: JSON.stringify({ callId: "after-crash", toolName: "echo", laneId: path, laneGeneration: generation })
    })
    void held.then(async response => {
      if ((await response.json() as any).status !== "success") return
      p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "AFTER" } } })
      p.reply(m.id, { stopReason: "end_turn" })
    })
    return true
  })
  try {
    const prompt: any[] = [{ role: "user", content: [{ type: "text", text: "old task" }] }], first: any[] = []
    for await (const part of (await model.doStream({ headers, prompt })).stream) {
      first.push(part)
      if (part.type === "text-delta" && h.client.isRunning()) h.processes[0]!.exit(1)
    }
    expect(first.some(part => part.type === "text-delta")).toBe(true)
    expect(first.some(part => part.type === "error")).toBe(true)
    prompt.push({ role: "assistant", content: [{ type: "text", text: "partial reply" }] }, { role: "user", content: [{ type: "text", text: "new task: call echo" }] })
    if (restart === "unavailable") {
      await expect(model.doStream({ headers, tools, prompt })).rejects.toMatchObject({ code: -32000, message: "restart unavailable" })
      expect(prompts).toBe(1)
      return
    }
    const next: any[] = []
    for await (const part of (await model.doStream({ headers, tools, prompt })).stream) next.push(part)
    expect(next.filter(part => part.type === "tool-call").map(part => part.toolName)).toEqual(["echo"])
    expect(next.some(part => part.type === "error")).toBe(false)
    prompt.push(
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "after-crash", toolName: "echo", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "after-crash", toolName: "echo", output: { type: "text", value: "host result" } }] }
    )
    const final: any[] = []
    for await (const part of (await model.doStream({ headers, tools, prompt })).stream) final.push(part)
    expect(final.some(part => part.type === "error")).toBe(false)
    expect(final.filter(part => part.type === "text-delta").map(part => part.delta).join("")).toBe("AFTER")
    expect(h.processes).toHaveLength(2)
    expect(prompts).toBe(2)
  } finally { await h.dispose(); await held?.catch(() => {}) }
})

import { expect, spyOn, test } from "bun:test"
import { readFileSync } from "node:fs"
import { createKiroAcp } from "../src/kiro-acp-provider"
import { KiroACPLanguageModel, formatConversationReplay } from "../src/kiro-acp-model"
import { v3Harness } from "./v3-fixtures"
import { deadline } from "./v3-call-fixture"
import { activeCallFixture } from "./v3-call-fixture"

for (const action of ["cancelTurn", "Kiro cancellation"]) test(`${action} signals an optional host listener and late output never resumes the model`, async () => {
  const h = v3Harness(), provider = createKiroAcp({ cwd: h.cwd, engine: "v3", agent: "code", stall: { afterMs: 0 } })
  const client = provider.getClient(), model = provider("model") as KiroACPLanguageModel
  const host = new AbortController(), events: string[] = []
  provider.onToolCallCancelled(id => { events.push(id); host.abort() })
  let held: Promise<Response> | undefined
  let resumption: ReturnType<typeof spyOn> | undefined
  try {
    h.handle((m, p) => {
      if (m.method === "session/prompt") {
        const bridge = Reflect.get(client, "sessionMcpEntries").get(m.params.sessionId)[0]
        const path = bridge.args[bridge.args.indexOf("--tools") + 1], file = JSON.parse(readFileSync(path, "utf8"))
        p.notify("session/update", {
          sessionId: m.params.sessionId,
          update: { sessionUpdate: "tool_call", toolCallId: "kiro-call", toolName: "echo", rawInput: {}, _meta: { kiro: { serverName: bridge.name } } }
        })
        p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 1 } } } })
        const server = client.getIPCServer()!
        held = fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, { method: "POST", headers: { authorization: `Bearer ${server.getSecret()}` },
          body: JSON.stringify({ callId: "host-call", toolName: "echo", args: {}, laneId: path, laneGeneration: file.laneGeneration }),
        })
        return true
      }
      if (m.method === "session/cancel") {
        p.reply(p.messages.find(message => message.method === "session/prompt").id, { stopReason: "cancelled" })
        return true
      }
    })
    const options = { headers: { "x-opencode-session-id": "host", "x-session-affinity": "host" },
      tools: [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const, properties: {} } }],
    }
    const prompt: any[] = [{ role: "user", content: [{ type: "text", text: "call echo" }] }]
    const first: any[] = []
    for await (const part of (await model.doStream({ ...options, prompt })).stream) first.push(part)
    expect(first.some(part => part.type === "tool-call" && part.toolCallId === "host-call")).toBe(true)
    expect(host.signal.aborted).toBe(false)
    if (action === "cancelTurn") expect(provider.cancelTurn({ sessionId: "host" })).toBe(true)
    else h.processes[0]!.reply(h.processes[0]!.messages.find(m => m.method === "session/prompt").id, { stopReason: "cancelled" })
    expect(await (await deadline(held!)).json()).toEqual({ status: "error", code: "TOOL_CANCELLED", error: "Tool execution was cancelled" })
    expect(host.signal.aborted).toBe(true)
    expect(events).toEqual(["host-call"])
    prompt.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: "host-call", toolName: "echo", input: {} }] })
    prompt.push({ role: "tool", content: [{ type: "tool-result", toolCallId: "host-call", toolName: "echo", output: { type: "text", value: "LATE_SECRET" } }] })
    resumption = spyOn(model as any, "resumeWithToolResults")
    for await (const _ of (await model.doStream({ ...options, prompt })).stream) {}
    expect(resumption).not.toHaveBeenCalled()
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toHaveLength(1)
    h.handle(() => false)
    prompt.push({ role: "user", content: [{ type: "text", text: "new query" }] })
    const next = await model.doStream({ ...options, prompt })
    for await (const part of next.stream) expect(part.type).not.toBe("error")
    expect(next.request?.body).toContain("new query")
    expect(next.request?.body).not.toContain("LATE_SECRET")
    expect(resumption).not.toHaveBeenCalled()
  } finally { resumption?.mockRestore(); await provider.shutdown(); await h.dispose(); await held?.catch(() => {}) }
})

test("mixed late results cannot lend shared synthetic media to a fresh user query", async () => {
  const h = await activeCallFixture()
  try {
    h.server.retireCall("cancelled")
    const model = new KiroACPLanguageModel("model", { client: h.client })
    const options: any = { prompt: [
        { role: "assistant", content: [{ type: "tool-call", toolCallId: "cancelled", toolName: "echo", input: {} }, { type: "tool-call", toolCallId: "other", toolName: "echo", input: {} }] },
        { role: "tool", content: [
            { type: "tool-result", toolCallId: "cancelled", toolName: "echo", output: { type: "text", value: "LATE_SECRET" } },
            { type: "tool-result", toolCallId: "other", toolName: "echo", output: { type: "text", value: "allowed" } },
          ] },
        { role: "user", content: [{ type: "text", text: "Attached media from tool result:" }, { type: "file", mediaType: "image/png", data: "SECRET_IMAGE" }] },
        { role: "user", content: [{ type: "text", text: "new query" }] },
      ] }
    const filtered = Reflect.get(model, "withoutCancelledResults").call(model, options)
    expect(JSON.stringify(filtered.prompt)).not.toContain("LATE_SECRET")
    expect(JSON.stringify(filtered.prompt)).not.toContain("SECRET_IMAGE")
    expect(JSON.stringify(filtered.prompt)).toContain("allowed")
    expect(JSON.stringify(filtered.prompt)).toContain("new query")
    expect(JSON.stringify(options.prompt)).toContain("LATE_SECRET")
    const replay = formatConversationReplay(filtered.prompt)
    expect(replay).toContain("Earlier tool call: echo")
    expect(replay).toContain("Tool execution was cancelled")
    expect(replay).not.toContain("LATE_SECRET")
    expect(replay).not.toContain("SECRET_IMAGE")
  } finally { await h.dispose() }
})

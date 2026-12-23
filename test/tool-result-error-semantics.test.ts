import { expect, spyOn } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Harness } from "./v3-fixtures"
import { isolatedTests } from "./v3-contract-process"

const test = isolatedTests(import.meta.url)

for (const engine of ["v2", "v3"] as const) test(`${engine} image handoff preserves the error status of its text-only sibling result`, async () => {
  const h = v3Harness({ engine }), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  let delivery: ReturnType<typeof spyOn> | undefined, pending: ReturnType<typeof spyOn> | undefined, ready: ReturnType<typeof spyOn> | undefined
  let promptId = 0, prompts = 0
  const tools = [{ type: "function" as const, name: "echo", inputSchema: {} }], headers = { "x-opencode-session-id": "owner" }
  h.handle((message, process) => {
    if (message.method === "session/cancel") { process.reply(promptId, { stopReason: "cancelled" }); return true }
    if (message.method !== "session/prompt") return
    if (++prompts > 1) { process.reply(message.id, { stopReason: "end_turn" }); return true }
    promptId = message.id
    const lane = Reflect.get(model, "sessionToolsFiles").get(message.params.sessionId)
    for (const callId of ["host-call", "image"])
      h.client.getLaneRouter()!.route({ callId, toolName: "echo", args: {}, laneId: lane.filePath, ...(engine === "v3" ? { laneGeneration: lane.generation } : {}) })
    if (engine === "v3") process.notify("session/update", { sessionId: message.params.sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage" } } } })
    return true
  })
  try {
    await h.client.start()
    if (engine === "v2") ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
    const server = h.client.getIPCServer()!
    pending = spyOn(server, "hasPendingCall").mockReturnValue(true)
    for await (const _ of (await model.doStream({ tools, headers, prompt: [{ role: "user", content: [{ type: "text", text: "query" }] }] })).stream) {}
    delivery = spyOn(server, "resolveToolResult").mockImplementation(() => {})
    const result = await model.doStream({ tools, headers, prompt: [{ role: "tool", content: [
          { type: "tool-result", toolCallId: "host-call", toolName: "echo", output: { type: "error-text", value: "missing file" } },
          { type: "tool-result", toolCallId: "image", toolName: "echo", output: { type: "content", value: [{ type: "image-data", data: "aW1hZ2U=", mediaType: "image/png" }] } },
        ] }] })
    for await (const _ of result.stream) {}
    expect(delivery).toHaveBeenCalledWith({ callId: "host-call", result: "missing file", isError: true })
    expect(prompts).toBe(2)
  } finally { delivery?.mockRestore(); pending?.mockRestore(); ready?.mockRestore(); await h.dispose() }
})
const cases = [
  { output: { type: "text", value: "ok" }, text: "ok", error: false },
  { output: { type: "json", value: { ok: true } }, text: '{"type":"json","value":{"ok":true}}', error: false },
  { output: { type: "content", value: [{ type: "text", text: "ok" }] }, text: "ok", error: false },
  { output: { type: "error-text", value: "missing file" }, text: "missing file", error: true },
  { output: { type: "error-json", value: { code: "missing" } }, text: '{"code":"missing"}', error: true },
  { output: { type: "execution-denied" }, text: "Tool execution denied", error: true },
  { output: { type: "execution-denied", reason: `  ${"r".repeat(1000)}  ` }, text: `Tool execution denied: ${"r".repeat(256)}`, error: true },
]

for (const engine of ["v2", "v3"] as const)
  for (const entry of cases)
    test(`${engine} preserves tool result semantics for ${entry.output.type}${"reason" in entry.output ? " with a bounded reason" : ""}`, async () => {
      const h = v3Harness({ engine }), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
      let ready: ReturnType<typeof spyOn> | undefined, pending: ReturnType<typeof spyOn> | undefined, delivered: ReturnType<typeof spyOn> | undefined
      let promptId = 0
      h.handle((message, process) => {
        if (message.method !== "session/prompt") return
        promptId = message.id
        const lane = Reflect.get(model, "sessionToolsFiles").get(message.params.sessionId)
        h.client.getLaneRouter()!.route({ callId: "host-call", toolName: "echo", args: {}, laneId: lane.filePath, ...(engine === "v3" ? { laneGeneration: lane.generation } : {}) })
        if (engine === "v3") process.notify("session/update", { sessionId: message.params.sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage" } } } })
        return true
      })
      const tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]
      try {
        await h.client.start()
        if (engine === "v2") ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(undefined)
        const ipc = h.client.getIPCServer()!
        pending = spyOn(ipc, "hasPendingCall").mockReturnValue(true)
        for await (const _ of (await model.doStream({ tools, prompt: [{ role: "user", content: [{ type: "text", text: "call" }] }] })).stream) {}
        delivered = spyOn(ipc, "resolveToolResult").mockImplementation(() => { h.processes[0]!.reply(promptId, { stopReason: "end_turn" }) })
        const result = await model.doStream({ tools, prompt: [
            { role: "user", content: [{ type: "text", text: "call" }] },
            { role: "assistant", content: [{ type: "tool-call", toolCallId: "host-call", toolName: "echo", input: {} }] },
            { role: "tool", content: [{ type: "tool-result", toolCallId: "host-call", toolName: "echo", output: entry.output as any }] },
          ] })
        for await (const _ of result.stream) {}
        expect(delivered).toHaveBeenCalledWith({ callId: "host-call", result: entry.text, isError: entry.error })
      } finally { delivered?.mockRestore(); pending?.mockRestore(); ready?.mockRestore(); await h.dispose() }
    })

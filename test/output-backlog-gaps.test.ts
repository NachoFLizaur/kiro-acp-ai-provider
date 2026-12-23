import { expect, spyOn } from "bun:test"
import { readFileSync } from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { isolatedTests } from "./v3-contract-process"
import { v3Harness } from "./v3-fixtures"

const test = isolatedTests(import.meta.url)
const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "query" }] }]

for (const engine of ["v2", "v3"] as const) {
  test(`${engine} yields between large frames of one stdout read so an active reader keeps the text backlog bounded`, async () => {
    const h = v3Harness({ engine }), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    const deltas = Array.from({ length: 24 }, (_, i) => String.fromCharCode(97 + i).repeat(1024 * 1024))
    let send!: () => void
    h.handle((message, process) => {
      if (message.method !== "session/prompt") return
      send = () => process.stdout.write(deltas.map(text => JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {
        sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text } },
      } })).join("\n") + "\n" + JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } }) + "\n")
      return true
    })
    try {
      const result = await model.doStream({ prompt }), parts: any[] = []
      const reading = (async () => { for await (const part of result.stream) parts.push(part) })()
      send()
      await reading
      expect(parts.some(part => part.type === "error")).toBe(false)
      expect(parts.filter(part => part.type === "text-delta").map(part => part.delta).join("")).toBe(deltas.join(""))
    } finally { await h.dispose() }
  }, 60000)

  for (const shape of ["escaped", "parallel"] as const) test(`${engine} charges ${shape} tool payloads only to the tool budget and drains them per call`, async () => {
    const h = v3Harness({ engine })
    let pending: ReturnType<typeof spyOn> | undefined, ready: ReturnType<typeof spyOn> | undefined
    try {
      await h.client.start()
      if (engine === "v2") ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(undefined)
      pending = spyOn(h.client.getIPCServer()!, "hasPendingCall").mockReturnValue(true)
      // escaped: ~9 MiB of quotes serializes to >16 MiB per payload part (text cap) but far below the tool cap.
      const calls = shape === "escaped" ? [{ callId: "quoted", args: { text: '"'.repeat(9 * 1024 * 1024) } }]
        : Array.from({ length: 80 }, (_, i) => ({ callId: `p${i}`, args: { i } }))
      h.handle((message, process) => {
        if (message.method !== "session/prompt") return
        const entry = Reflect.get(h.client, "sessionMcpEntries").get(message.params.sessionId)[0]
        const path = entry.args[entry.args.indexOf("--tools") + 1], file = JSON.parse(readFileSync(path, "utf8"))
        for (const c of calls) h.client.getLaneRouter()!.route({ ...c, toolName: "echo", laneId: path, ...(engine === "v3" ? { laneGeneration: file.laneGeneration } : {}) })
        if (engine === "v3") process.notify("session/update", { sessionId: message.params.sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage" } } } })
        return true
      })
      const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } }), parts: any[] = []
      for await (const part of (await model.doStream({ prompt, tools: [{ type: "function", name: "echo", inputSchema: { type: "object" } }] })).stream) parts.push(part)
      expect(parts.filter(part => part.type === "error")).toEqual([])
      expect(parts.filter(part => part.type === "tool-call").map(part => part.toolCallId)).toEqual(calls.map(c => c.callId))
    } finally { ready?.mockRestore(); pending?.mockRestore(); await h.dispose() }
  }, 60000)
}

import { expect, spyOn } from "bun:test"
import { readFileSync } from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { isolatedTests } from "./v3-contract-process"
import { v3Harness } from "./v3-fixtures"

const test = isolatedTests(import.meta.url)
const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "query" }] }]

for (const engine of ["v2", "v3"] as const) {
  for (const chunks of [2000, 1])
    test(chunks === 1 ? `${engine} delivers a large text frame to an active reader` : `${engine} drains a single stdout read with two thousand text chunks in order`, async () => {
      const h = v3Harness({ engine }), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
      const deltas = chunks === 1 ? ["x".repeat(5 * 1024 * 1024)] : Array.from({ length: chunks }, (_, i) => `${i},`)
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
        expect(parts.filter(part => part.type === "text-delta").map(part => part.delta).join("")).toBe(deltas.join(""))
        expect(parts.some(part => part.type === "error")).toBe(false)
      } finally { await h.dispose() }
    })

  for (const rejectClose of [false, true])
    test(
      rejectClose ? `${engine} handles a rejected tool-segment close without an unhandled rejection` : `${engine} delivers five megabyte tool arguments without an unhandled close rejection`,
      async () => {
        const h = v3Harness({ engine }), failures: unknown[] = []
        const unhandled = (error: unknown) => { failures.push(error) }
        process.on("unhandledRejection", unhandled)
        let pending: ReturnType<typeof spyOn> | undefined, ready: ReturnType<typeof spyOn> | undefined, closing: ReturnType<typeof spyOn> | undefined
        let reader: ReadableStreamDefaultReader<any> | undefined
        try {
          await h.client.start()
          if (engine === "v2") ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(undefined)
          pending = spyOn(h.client.getIPCServer()!, "hasPendingCall").mockReturnValue(true)
          if (rejectClose) closing = spyOn(WritableStreamDefaultWriter.prototype, "close").mockRejectedValue(new Error("reader abandoned"))
          const input = { text: "x".repeat(rejectClose ? 4096 : 5 * 1024 * 1024) }
          h.handle((message, process) => {
            if (message.method !== "session/prompt") return
            const entries = Reflect.get(h.client, "sessionMcpEntries").get(message.params.sessionId), entry = entries[0]
            const path = entry.args[entry.args.indexOf("--tools") + 1], file = JSON.parse(readFileSync(path, "utf8"))
            h.client.getLaneRouter()!.route({ callId: "large-call", toolName: "echo", args: input, laneId: path, ...(engine === "v3" ? { laneGeneration: file.laneGeneration } : {}) })
            if (engine === "v3") process.notify("session/update", { sessionId: message.params.sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage" } } } })
            return true
          })
          const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } }), parts: any[] = []
          reader = (await model.doStream({ prompt, tools: [{ type: "function", name: "echo", inputSchema: { type: "object" } }] })).stream.getReader()
          for (;;) {
            const item = await reader.read()
            if (item.done) break
            parts.push(item.value)
            if (item.value.type === "finish") break
          }
          await new Promise<void>(resolve => setImmediate(resolve))
          await new Promise<void>(resolve => setImmediate(resolve))
          expect(parts.find(part => part.type === "tool-call")?.input).toBe(JSON.stringify(input))
          expect(failures).toEqual([])
          if (rejectClose) await expect(reader.read()).rejects.toThrow("reader abandoned")
          else expect((await reader.read()).done).toBe(true)
        } finally { await reader?.cancel().catch(() => {}); closing?.mockRestore(); ready?.mockRestore(); pending?.mockRestore(); await h.dispose(); process.off("unhandledRejection", unhandled) }
      })
}

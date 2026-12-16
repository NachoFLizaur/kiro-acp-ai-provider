import { expect, spyOn } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Harness } from "./v3-fixtures"
import { isolatedTests } from "./v3-contract-process"
import { deadline } from "./v3-call-fixture"

const test = isolatedTests(import.meta.url)
test("a cancelled image handoff keeps a sibling conversation on the legacy process alive", async () => {
  const h = v3Harness({ engine: "v2" }), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  const tools = [{ type: "function" as const, name: "echo", inputSchema: {} }], user = (text: string): any => ({ role: "user", content: [{ type: "text", text }] })
  const abort = new AbortController(), requests: Promise<Response>[] = []
  let imageSession = "", siblingSession = "", siblingId = 0
  h.handle((message, proc) => {
    if (message.method === "session/cancel") return true
    if (message.method !== "session/prompt") return
    if (imageSession) { siblingSession = message.params.sessionId; siblingId = message.id; return true }
    imageSession = message.params.sessionId
    const lane = Reflect.get(model, "sessionToolsFiles").get(imageSession), server = h.client.getIPCServer()!
    requests.push(
      fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, {
        method: "POST",
        headers: { authorization: `Bearer ${server.getSecret()}` },
        body: JSON.stringify({ callId: "image", toolName: "echo", args: {}, laneId: lane.filePath })
      })
    )
    return true
  })
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  try {
    const headers = { "x-opencode-session-id": "image-owner" }
    for await (const _ of (await model.doStream({ tools, headers, prompt: [user("image")] })).stream) {}
    const sibling = await model.doStream({ tools, headers: { "x-opencode-session-id": "sibling" }, prompt: [user("sibling")] })
    const stop = spyOn(h.client, "stop")
    const schedule = globalThis.setTimeout, timers = spyOn(globalThis, "setTimeout").mockImplementation(schedule)
    try {
      const waiting = model.doStream({
        tools,
        headers,
        abortSignal: abort.signal,
        prompt: [
          user("image"),
          { role: "assistant", content: [{ type: "tool-call", toolCallId: "image", toolName: "echo", input: {} }] },
          {
            role: "tool",
            content: [{ type: "tool-result", toolCallId: "image", toolName: "echo", output: { type: "content", value: [{ type: "image-data", data: "aW1hZ2U=", mediaType: "image/png" }] } }]
          }
        ]
      })
      await new Promise(resolve => setImmediate(resolve)); abort.abort()
      for await (const _ of (await deadline(waiting)).stream) {}
      expect(stop).not.toHaveBeenCalled()
      expect(timers.mock.calls.some(([, delay]) => delay === 5000)).toBe(false)
      const parts: any[] = [], reading = (async () => { for await (const part of sibling.stream) parts.push(part) })()
      h.processes[0]!.notify("session/update", { sessionId: siblingSession, update: { sessionUpdate: "agent_message_chunk", content: { text: "sibling survived" } } })
      h.processes[0]!.reply(siblingId, { stopReason: "end_turn" })
      await deadline(reading)
      expect(parts.some(part => part.type === "text-delta" && part.delta === "sibling survived")).toBe(true)
    } finally { timers.mockRestore(); stop.mockRestore() }
  } finally { ready.mockRestore(); await h.dispose(); await Promise.all(requests.map(request => request.catch(() => {}))) }
})

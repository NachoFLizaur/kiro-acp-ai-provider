import { expect, spyOn } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Harness } from "./v3-fixtures"
import { isolatedTests } from "./v3-contract-process"

const test = isolatedTests(import.meta.url)
test("a scoped call settled during debounce never reaches the host with cleared arguments", async () => {
  const h = v3Harness(), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  let request: Promise<Response> | undefined, route: ReturnType<typeof spyOn> | undefined
  h.handle((message, proc) => {
    if (message.method !== "session/prompt") return
    const server = h.client.getIPCServer()!, router = h.client.getLaneRouter()!, original = router.route.bind(router)
    route = spyOn(router, "route").mockImplementation(call => { original(call); server.cancelToolCall(call.callId) })
    const lane = Reflect.get(model, "sessionToolsFiles").get(message.params.sessionId)
    request = fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.getSecret()}` },
      body: JSON.stringify({ callId: "cancelled", toolName: "echo", args: { meaningful: "input" }, laneId: lane.filePath, laneGeneration: lane.generation })
    })
    void request.then(() => proc.reply(message.id, { stopReason: "end_turn" }))
    return true
  })
  try {
    const parts: any[] = []
    for await (const part of (await model.doStream({ tools: [{ type: "function", name: "echo", inputSchema: {} }], prompt: [{ role: "user", content: [{ type: "text", text: "query" }] }] })).stream)
      parts.push(part)
    expect(parts.filter(part => part.type === "tool-call")).toEqual([])
    expect(h.client.getIPCServer()!.getPendingCount()).toBe(0)
    expect(Reflect.get(model, "pendingTurns").size).toBe(0)
  } finally { route?.mockRestore(); await h.dispose(); await request?.catch(() => {}) }
})

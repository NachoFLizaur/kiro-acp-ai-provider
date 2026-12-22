import { expect, spyOn, test } from "bun:test"
import { captureContinuationHistory, compatibleContinuation } from "../src/continuation-history"
import { lostTurnFixture } from "./v3-lost-turn-fixture"

const user = (text: string): any => ({ role: "user", content: [{ type: "text", text }] })
const answer = (text: string): any => ({ role: "assistant", content: [{ type: "text", text }] })
const pair = (id: string): any[] => [
  { role: "assistant", content: [{ type: "tool-call", toolCallId: id, toolName: "echo", input: {} }] },
  { role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName: "echo", output: { type: "text", value: "r" } }] }
]
const calls = new Map([["p", { callId: "p", toolName: "echo", args: {} }]])

test("a message sent after the result may repeat an earlier one only while the earlier one is still in place", () => {
  const history = [user("yes"), answer("first"), user("continue")], saved = captureContinuationHistory(history)!
  const accepts = (...prompt: any[]) => compatibleContinuation(saved, prompt, calls, ["p"])
  expect(accepts(...history, ...pair("p"), user("continue"))).toBe(true)
  expect(accepts(...history, ...pair("p"), user("yes"))).toBe(true)
  expect(accepts(history[2], ...pair("p"), user("continue"))).toBe(true)
  expect(accepts(history[2], ...pair("p"), user("yes"))).toBe(false)
  expect(accepts(...pair("p"), user("continue"))).toBe(false)
  expect(accepts(...history.slice(0, 2), ...pair("p"), user("continue"))).toBe(false)
  expect(accepts(...history, ...pair("p"), answer("first"))).toBe(false)
})

test("a repeated message after the result is steered into the waiting turn", async () => {
  const h = await lostTurnFixture({}, undefined, [user("yes"), answer("first"), user("continue")])
  const steers: string[] = []
  h.handle((message, proc) => {
    if (message.method !== "_session/steer") return
    steers.push(message.params.message ?? JSON.stringify(message.params)); proc.reply(message.id, { queued: true }); return true
  })
  const server = h.client.getIPCServer()!, resolve = server.resolveToolResult.bind(server)
  const resolved = spyOn(server, "resolveToolResult").mockImplementation(request => { resolve(request); h.processes[0]!.reply(h.promptId, { stopReason: "end_turn" }) })
  try {
    const result = await h.model.doStream({ tools: h.tools, prompt: [...h.history, user("continue")] })
    for await (const _ of result.stream) {}
    expect(result.request?.body).toBe("[tool result resumption]")
    expect(resolved).toHaveBeenCalledTimes(1)
    expect(steers).toHaveLength(1)
    expect(steers[0]).toContain("continue")
    expect(h.processes[0]!.messages.filter(message => message.method === "session/prompt")).toHaveLength(1)
  } finally { resolved.mockRestore(); await h.dispose() }
})

import { expect, spyOn, test } from "bun:test"
import { heldCallsFixture, calls, results, user } from "./held-calls-fixture"
import { deadline } from "./v3-call-fixture"
import { tick } from "./unread-calls-fixture"

const good = { type: "text", value: "HOST OUTPUT" }
const history = [user("task"), calls("one"), results({ one: good }), user("also as JSON")]
const texts = (prompt: any) => prompt.prompt.map((block: any) => block.text).join("\n")
const count = (text: string, part: string) => text.split(part).length - 1

for (const steering of ["refused", "failed", "queued"]) test(`a prompt that ends while steering is ${steering} continues with the result and the new text once`, async () => {
  const h = await heldCallsFixture("v3", ["one"])
  let steer: ReturnType<typeof spyOn> | undefined, clear: ReturnType<typeof spyOn> | undefined
  try {
    await h.send([user("task")])
    clear = spyOn(h.client, "clearSteers").mockResolvedValue(undefined as any)
    steer = spyOn(h.client, "steer").mockImplementation(async () => {
      h.settle(); await tick()
      if (steering === "failed") throw new Error("no active prompt")
      return steering === "queued"
    })
    h.next((message, process) => {
      process.notify("session/update", { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "continued" } } })
      process.reply(message.id, { stopReason: "end_turn" })
    })
    const { parts } = await deadline(h.send(history), 4000)
    expect(h.prompts).toHaveLength(2)
    expect(h.prompts[1].sessionId).toBe(h.prompts[0].sessionId)
    expect(count(texts(h.prompts[1]), "HOST OUTPUT")).toBe(1)
    expect(count(texts(h.prompts[1]), "also as JSON")).toBe(1)
    expect(await deadline(h.responses.get("one")!)).toEqual({ status: "success", result: "HOST OUTPUT" })
    expect(parts.filter(part => part.type === "text-delta").map(part => part.delta)).toEqual(["continued"])
    expect(parts.filter(part => part.type === "stream-start" || part.type === "finish")).toHaveLength(2)
    expect(h.cancelled).toEqual([])
    expect(Reflect.get(h.model, "pendingTurns").size).toBe(0)
    expect(h.turns.cancel({ sessionId: "host" })).toBe(false)
    await h.send([...history, { role: "assistant", content: [{ type: "text", text: "continued" }] }, user("next")])
    expect(texts(h.prompts[2])).toBe("next")
  } finally { steer?.mockRestore(); clear?.mockRestore(); await h.dispose() }
})

test("a call the host never saw is released when its prompt ends during steering", async () => {
  const h = await heldCallsFixture("v3", ["one"])
  let steer: ReturnType<typeof spyOn> | undefined
  try {
    await h.send([user("task")])
    void h.hold("unseen")
    while (!h.client.getIPCServer()!.hasPendingCall("unseen")) await Bun.sleep(1)
    steer = spyOn(h.client, "steer").mockImplementation(async () => { h.settle(); await tick(); return false })
    const { parts } = await deadline(h.send(history), 4000)
    expect(parts.some(part => part.type === "tool-call" || part.type === "error")).toBe(false)
    expect((await deadline(h.responses.get("unseen")!)).code).toBe("TOOL_CANCELLED")
    expect(texts(h.prompts[1])).toContain("HOST OUTPUT")
  } finally { steer?.mockRestore(); await h.dispose() }
})

test("a prompt that fails during steering reports the failure", async () => {
  const h = await heldCallsFixture("v3", ["one"])
  let steer: ReturnType<typeof spyOn> | undefined
  try {
    await h.send([user("task")])
    const id = h.processes[0]!.messages.findLast(message => message.method === "session/prompt").id
    steer = spyOn(h.client, "steer").mockImplementation(async () => { h.processes[0]!.error(id, -32000, "model failed"); await tick(); return false })
    const { parts } = await deadline(h.send(history), 4000)
    expect(parts.filter(part => part.type === "error").map(part => part.error.message)).toEqual(["model failed"])
  } finally { steer?.mockRestore(); await h.dispose() }
})

test("a host cancellation during steering sends no continuation", async () => {
  const h = await heldCallsFixture("v3", ["one"])
  let steer: ReturnType<typeof spyOn> | undefined
  try {
    await h.send([user("task")])
    steer = spyOn(h.client, "steer").mockImplementation(async () => { h.turns.cancel({ sessionId: "host" }); await tick(); return false })
    const { parts } = await deadline(h.send(history), 4000)
    expect(parts.some(part => part.type === "error")).toBe(true)
    expect(h.prompts).toHaveLength(1)
    expect((await deadline(h.responses.get("one")!)).code).toBe("TOOL_CANCELLED")
  } finally { steer?.mockRestore(); await h.dispose() }
})

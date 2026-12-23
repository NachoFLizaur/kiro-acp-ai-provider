import { expect, spyOn, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { calls, heldCallsFixture, PNG, results, tools, user } from "./held-calls-fixture"
import { assistant } from "./session-choice-fixture"

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 10))
const R = results({ c1: { type: "text", value: "HOST_RESULT" } })
const texts = (h: any) => h.prompts.map((p: any) => p.prompt.map((block: any) => block.text ?? block.type).join("\n"))
const ended = async () => {
  const h = await heldCallsFixture("v3", ["c1"])
  await h.send([user("task")])
  h.settle(); await tick()
  return h
}

for (const [name, late] of [
  ["alone", [user("task"), calls("c1"), R]],
  ["before the other message", [user("task"), calls("c1"), R, user("side remark"), assistant("noted"), user("and now?")]],
] as const) test(`a result that arrives ${name} after another request used the session reaches Kiro`, async () => {
  const h = await ended()
  try {
    await h.send([user("task"), user("side remark")])
    expect(h.client.getIPCServer()!.getPendingCount()).toBe(0)
    await h.send([...late])
    const [, , last] = texts(h)
    expect(last).toContain("HOST_RESULT")
    expect(last).toContain("Continue the task you were working on")
    expect(last.includes("and now?")).toBe(late.length > 3)
    expect(new Set(h.prompts.map((p: any) => p.sessionId)).size).toBe(1)
    expect(h.cancelled).toEqual([])
    await h.send([...late, assistant("done"), user("next")])
    expect(texts(h)[3]).toBe("next")
  } finally { await h.dispose() }
})

test("a result survives another request sent through a second model object", async () => {
  const h = await ended()
  try {
    const other = new KiroACPLanguageModel("model", { client: h.client, turns: h.turns, stall: { afterMs: 0 } })
    const headers = { "x-session-affinity": "conversation", "x-opencode-session-id": "host" }
    for (const prompt of [[user("task"), user("side remark")], [user("task"), calls("c1"), R]])
      for await (const _ of (await other.doStream({ tools, headers, prompt })).stream) {}
    expect(texts(h)[2]).toContain("HOST_RESULT")
  } finally { await h.dispose() }
})

for (const followed of [false, true]) test(`a result is sent again when its first continuation failed, new message=${followed}`, async () => {
  const h = await ended()
  let fail: ReturnType<typeof spyOn> | undefined
  try {
    const prompt = [user("task"), calls("c1"), R, ...(followed ? [user("also this")] : [])]
    fail = spyOn(h.client, "waitForModelOption").mockRejectedValueOnce(new Error("no model options"))
    await expect(h.send(prompt)).rejects.toThrow("no model options")
    expect(h.prompts).toHaveLength(1)
    await h.send(prompt)
    expect(texts(h)[1]).toContain('<tool_result tool="echo">\nHOST_RESULT\n</tool_result>')
    expect(texts(h)[1].includes("also this")).toBe(followed)
  } finally { fail?.mockRestore(); await h.dispose() }
})

test("a cancelled turn does not bring its result back", async () => {
  const h = await ended()
  try {
    await h.send([user("task"), user("side remark")])
    expect(h.turns.cancel({ sessionId: "host" })).toBe(true)
    await h.send([user("task"), calls("c1"), R])
    expect(h.prompts).toHaveLength(2)
  } finally { await h.dispose() }
})

test("a clear forgets the results of an ended turn", async () => {
  const h = await ended()
  try {
    await h.send([user("task"), user("side remark")])
    await h.client.executeCommand(h.prompts[0].sessionId, "clear")
    await h.send([user("task"), calls("c1"), R, user("after clear")])
    expect(texts(h).at(-1)).not.toContain("HOST_RESULT")
  } finally { await h.dispose() }
})

test("a result with an image reaches Kiro with the image after another request", async () => {
  const h = await ended()
  try {
    await h.send([user("task"), user("side remark")])
    await h.send([user("task"), calls("c1"), results({ c1: { type: "content", value: [{ type: "text", text: "IMAGE TEXT" }, PNG] } })])
    expect(texts(h)[2]).toContain("IMAGE TEXT")
    expect(h.prompts[2].prompt.filter((block: any) => block.type === "image")).toHaveLength(1)
  } finally { await h.dispose() }
})

const label = "Earlier turns of this conversation, answered by another assistant"

for (const steered of [false, true]) test(`a result that a side session answered is no task for the main session, new text=${steered}`, async () => {
  const h = await ended(), headers = { "x-session-affinity": "conversation", "x-opencode-session-id": "host" }
  let finish = () => {}
  h.next((message, process) => {
    const end = () => process.reply(message.id, { stopReason: "end_turn" })
    if (h.prompts.length === 2) finish = end
    else end()
  })
  try {
    await h.model.doStream({ tools, headers, prompt: [user("task"), user("open request")] })
    const history = [user("task"), calls("c1"), R, ...(steered ? [user("and this")] : [])]
    await h.send(history)
    expect(h.prompts[2].sessionId).not.toBe(h.prompts[1].sessionId)
    expect(texts(h)[2]).toContain("HOST_RESULT")
    finish(); await tick()
    const answered = [...history, assistant("handled the result"), user("new question")]
    await h.send(answered)
    expect(h.prompts[3].sessionId).toBe(h.prompts[1].sessionId)
    expect(texts(h)[3]).toStartWith(`<context>\n${label}`)
    expect(texts(h)[3]).toEndWith("Act only on what follows.\n\nnew question")
    expect(texts(h)[3]).toContain("HOST_RESULT")
    expect(texts(h)[3]).toContain("Assistant: handled the result")
    expect(texts(h)[3]).not.toContain("Continue the task")
    await h.send([...answered, assistant("ok"), user("last")])
    expect(texts(h)[4]).toBe("last")
  } finally { finish(); await h.dispose() }
})

test("a late result that another model answered is told as earlier conversation", async () => {
  const h = await ended()
  try {
    await h.send([user("task"), calls("c1"), R, assistant("another model answered"), user("new question")])
    expect(texts(h)[1]).toStartWith(`<context>\n${label}`)
    expect(texts(h)[1]).toContain("HOST_RESULT")
    expect(texts(h)[1]).toEndWith("Act only on what follows.\n\nnew question")
  } finally { await h.dispose() }
})

test("a late result without an answer stays a task after a side session failed", async () => {
  const h = await ended(), headers = { "x-session-affinity": "conversation", "x-opencode-session-id": "host" }
  let finish = () => {}
  h.next((message, process) => {
    if (h.prompts.length === 2) finish = () => process.reply(message.id, { stopReason: "end_turn" })
    else if (h.prompts.length === 3) process.error(message.id, -32603, "overloaded")
    else process.reply(message.id, { stopReason: "end_turn" })
  })
  try {
    await h.model.doStream({ tools, headers, prompt: [user("task"), user("open request")] })
    const history = [user("task"), calls("c1"), R]
    await h.send(history)
    finish(); await tick()
    await h.send([...history, assistant(""), user("new question")])
    expect(texts(h)[3]).toContain("HOST_RESULT")
    expect(texts(h)[3]).toContain("Continue the task you were working on")
  } finally { finish(); await h.dispose() }
})

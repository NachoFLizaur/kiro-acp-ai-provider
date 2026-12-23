import { expect, spyOn, test } from "bun:test"
import { answered, cancelledPromptFixture, chat, hostOnly } from "./cancelled-prompt-fixture"
import { assistant, engines, user } from "./session-choice-fixture"
import { deadline } from "./v3-call-fixture"

const second = [user("first"), assistant("partial"), user("second")]
const third = [...second, assistant("new"), user("third")]
const explicit = { sessionId: "explicit" }

/** Shorten the wait for a prompt that Kiro never ends. */
function shortLimit() {
  const schedule = globalThis.setTimeout
  return spyOn(globalThis, "setTimeout").mockImplementation(((callback: any, delay?: number, ...args: any[]) =>
    schedule(callback, delay === 5000 ? 30 : delay, ...args)) as any)
}

for (const engine of engines) for (const [name, config, headers, other] of [
  ["one model", {}, chat, false],
  ["another model", {}, chat, true],
  ["an explicit session without affinity", explicit, hostOnly, false],
  ["another model on an explicit session", explicit, chat, true],
] as const) for (const how of ["signal", "cancelTurn", "held"] as const)
  test(`${engine} keeps the messages after an interrupt in one session: ${name}, ${how}`, async () => {
    const h = cancelledPromptFixture(engine, 40, config), first = h.model(), next = other ? h.model() : first
    try {
      const running = h.interrupted(first, headers, how)
      await deadline(how === "signal" ? new Promise(resolve => setTimeout(resolve, 20)) : running)
      expect(await deadline(answered(next, headers, second))).toBe("new")
      expect(h.order).toEqual(["prompt", "cancel", "ended", "prompt"])
      expect(await deadline(answered(next, headers, third))).toBe("new")
      expect(h.prompts.map(prompt => prompt.sessionId)).toEqual(Array(3).fill(h.prompts[0]!.sessionId))
      expect(h.prompts.slice(1).map(prompt => prompt.text)).toEqual(["second", "third"])
      await running
    } finally { await h.dispose() }
  })

for (const engine of engines) test(`${engine} keeps the end of a cancelled prompt away from the next answer and its tool call`, async () => {
  const h = cancelledPromptFixture(engine, 40), model = h.model()
  let held: Promise<any> | undefined
  h.answer(prompt => {
    h.say(prompt, "new")
    held = h.call(model, "next", prompt.sessionId)
    setTimeout(() => {
      h.client.getIPCServer()!.resolveToolResult({ callId: "next", result: "done" })
      prompt.process.reply(prompt.id, { stopReason: "end_turn" })
    }, 80)
  })
  try {
    await h.interrupted(model, chat)
    expect(await deadline(answered(model, chat, second))).toBe("new")
    expect(await deadline(held!)).toEqual({ status: "success", result: "done" })
  } finally { await h.dispose() }
})

for (const engine of engines) for (const [name, config, headers] of [
  ["a saved session", {}, chat], ["an explicit session", explicit, chat], ["an explicit session without affinity", explicit, hostOnly],
] as const) test(`${engine} replays the conversation when a cancelled prompt never ends: ${name}`, async () => {
  const h = cancelledPromptFixture(engine, undefined, config), model = h.model(), limit = shortLimit()
  try {
    await h.interrupted(model, headers)
    h.answer(prompt => {
      if (h.prompts.length === 2) h.end()
      h.say(prompt, "new")
      prompt.process.reply(prompt.id, { stopReason: "end_turn" })
    })
    expect(await deadline(answered(model, headers, second))).toBe("new")
    expect(await deadline(answered(model, headers, third))).toBe("new")
    const [old, replay, last] = h.prompts
    expect(replay!.sessionId).not.toBe(old!.sessionId)
    expect(replay!.text).toContain("first")
    expect(replay!.text).toContain("second")
    expect({ sessionId: last!.sessionId, text: last!.text }).toEqual({ sessionId: replay!.sessionId, text: "third" })
  } finally { limit.mockRestore(); await h.dispose() }
})

for (const engine of engines) test(`${engine} sends nothing when the waiting message is interrupted too`, async () => {
  const h = cancelledPromptFixture(engine, 150), model = h.model(), abort = new AbortController()
  try {
    await h.interrupted(model, chat)
    const waiting = answered(model, chat, second, abort.signal).catch(error => error.message)
    await new Promise(resolve => setTimeout(resolve, 10))
    abort.abort()
    expect(await deadline(waiting, 60)).toBe("Request was cancelled by user")
    expect(h.prompts).toHaveLength(1)
    expect(await deadline(answered(model, chat, second))).toBe("new")
    expect(h.prompts).toHaveLength(2)
  } finally { await h.dispose() }
})

for (const engine of engines) test(`${engine} answers messages that wait for one cancelled prompt in order`, async () => {
  const h = cancelledPromptFixture(engine, 40), model = h.model()
  try {
    await h.interrupted(model, chat)
    const answers = [answered(model, chat, second), answered(model, chat, third)]
    expect(await deadline(Promise.all(answers))).toEqual(["new", "new"])
    expect(h.prompts.slice(1).map(prompt => prompt.text.endsWith("third"))).toEqual([false, true])
    expect(h.order.slice(0, 4)).toEqual(["prompt", "cancel", "ended", "prompt"])
  } finally { await h.dispose() }
})

test("v3 compacts after a message that waits for a cancelled prompt", async () => {
  const h = cancelledPromptFixture("v3", 40), model = h.model()
  try {
    await h.interrupted(model, chat)
    const waiting = answered(model, chat, second)
    await new Promise(resolve => setTimeout(resolve, 10))
    const compacted = h.client.executeCommand(h.prompts[0]!.sessionId, "compact")
    expect(await deadline(waiting)).toBe("new")
    expect((await deadline(compacted)).success).toBe(true)
    expect(h.order).toEqual(["prompt", "cancel", "ended", "prompt", "compact"])
  } finally { await h.dispose() }
})

test("v3 answers a waiting message after Kiro crashes", async () => {
  const h = cancelledPromptFixture("v3"), model = h.model()
  try {
    await h.interrupted(model, chat)
    const waiting = answered(model, chat, second)
    await new Promise(resolve => setTimeout(resolve, 10))
    h.processes[0]!.exit(1)
    expect(await deadline(waiting)).toBe("new")
    expect(h.prompts).toHaveLength(2)
  } finally { await h.dispose() }
})

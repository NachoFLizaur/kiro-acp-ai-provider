import { expect, spyOn, test } from "bun:test"
import { answered, cancelledPromptFixture, chat } from "./cancelled-prompt-fixture"
import { assistant, engines, user } from "./session-choice-fixture"
import { deadline } from "./v3-call-fixture"

const second = [user("first"), assistant("partial"), user("second")]

/** Give up the wait for a cancelled prompt before the slow process below has ended. */
function shortLimit() {
  const schedule = globalThis.setTimeout
  return spyOn(globalThis, "setTimeout").mockImplementation(((callback: any, delay?: number, ...args: any[]) =>
    schedule(callback, delay === 5000 ? 30 : delay, ...args)) as any)
}

for (const engine of engines) test(`${engine} a message sent while a client stops does not wait for the cancelled prompt and keeps the session`, async () => {
  const h = cancelledPromptFixture(engine), model = h.model(), limit = shortLimit()
  try {
    await h.interrupted(model, chat)
    const process = h.processes[0]!, finish = process.exit.bind(process)
    process.exit = code => { setTimeout(() => finish(code), 150) }
    const stopping = h.client.stop()
    expect(await deadline(answered(model, chat, second), 4000)).toBe("new")
    await stopping
    expect(h.processes).toHaveLength(2)
    expect(h.prompts.map(prompt => prompt.sessionId)).toEqual(Array(2).fill(h.prompts[0]!.sessionId))
  } finally { limit.mockRestore(); await h.dispose() }
})

for (const engine of engines) test(`${engine} a message after Kiro exits does not wait for a cancelled prompt while the output pipe stays open`, async () => {
  const h = cancelledPromptFixture(engine), model = h.model()
  try {
    await h.interrupted(model, chat)
    h.processes[0]!.emit("exit", 1, null)
    const start = performance.now()
    expect(await deadline(answered(model, chat, second), 4000)).toBe("new")
    expect(performance.now() - start).toBeLessThan(3000)
    expect(h.prompts).toHaveLength(2)
  } finally { await h.dispose() }
})

for (const engine of engines) test(`${engine} a message after the session was closed does not wait for its cancelled prompt`, async () => {
  const h = cancelledPromptFixture(engine), model = h.model()
  try {
    await h.interrupted(model, chat)
    const { sessionId } = h.prompts[0]!
    if (engine === "v3") void h.client.closeSession(sessionId)
    else h.client.discardCancelledPrompt(sessionId)
    expect(await deadline(answered(model, chat, second), 1500)).toBe("new")
  } finally { await h.dispose() }
})

test("v2 a message after the private agent was refused does not wait for a cancelled prompt", async () => {
  const h = cancelledPromptFixture("v2"), model = h.model()
  try {
    await h.interrupted(model, chat)
    const { process, sessionId } = h.prompts[0]!
    process.notify("session/update", { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "other" } })
    while (h.client.isRunning()) await new Promise(setImmediate)
    expect(await deadline(answered(model, chat, second), 1500)).toBe("new")
    expect(h.prompts).toHaveLength(2)
  } finally { await h.dispose() }
})

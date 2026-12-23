import { expect, spyOn, test } from "bun:test"
import { hasLostPrompt } from "../src/client-failure"
import { lostTurn } from "../src/lost-turns"
import { loadPersistedSession } from "../src/session-storage"
import { calls, heldCallsFixture, results, user } from "./held-calls-fixture"
import { deadline } from "./v3-call-fixture"

const transcript = [user("Task"), calls("one"), results({ one: { type: "text", value: "HOST_RESULT" } })]

test.each([
  ["v2", "the loaded session"], ["v2", "a replacement session"], ["v3", "a replacement session"]
] as const)("%s: a prompt that could not be written to %s is replayed by the retry", async (engine, target) => {
  const h = await heldCallsFixture(engine, ["one"])
  const load = target === "a replacement session" && engine === "v2"
    ? spyOn(h.client, "loadSession").mockRejectedValue(new Error("Session not found")) : undefined
  try {
    await h.send([user("Task")])
    const previous = h.prompts[0].sessionId
    h.processes[0]!.exit(1)
    await h.responses.get("one")
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(hasLostPrompt(h.client, previous)).toBe(true)

    const prompt = h.client.prompt.bind(h.client)
    let unsent = 0, marked: boolean | undefined
    h.client.prompt = async options => {
      const { stdin } = h.processes.at(-1)!
      Object.defineProperty(stdin, "writable", { configurable: true, value: false })
      try {
        unsent++
        // A v3 restart forgets the markers, so only the lost call remains there.
        marked ??= hasLostPrompt(h.client, previous)
        return await prompt(options)
      } finally { delete (stdin as any).writable }
    }
    const failed = await deadline(h.send(transcript))
    expect(failed.parts.find(part => part.type === "error")?.error.message).toContain("Client is not running")
    expect(unsent).toBeGreaterThan(0)
    expect(h.prompts).toHaveLength(1)
    expect(marked).toBe(engine === "v2")
    expect(hasLostPrompt(h.client, previous)).toBe(marked!)
    expect(lostTurn(h.client, "one")?.state).toBe("waiting")
    expect(loadPersistedSession(h.cwd, "conversation")?.kiroSessionId).toBe(target === "the loaded session" ? previous : undefined)

    h.client.prompt = prompt
    expect((await deadline(h.send(transcript))).body).toContain("HOST_RESULT")
    expect(h.prompts).toHaveLength(2)
    expect(hasLostPrompt(h.client, previous)).toBe(false)
    expect(h.turns.cancel({ sessionId: "host" })).toBe(false)
    expect(h.prompts[1].sessionId === previous).toBe(target === "the loaded session")
  } finally {
    load?.mockRestore()
    await h.dispose()
  }
})

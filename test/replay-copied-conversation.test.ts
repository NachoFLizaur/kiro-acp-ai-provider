import { expect, test } from "bun:test"
import { lostTurn } from "../src/lost-turns"
import { calls, heldCallsFixture, results, user } from "./held-calls-fixture"
import { deadline } from "./v3-call-fixture"

const LATE = "[late tool result]"
const transcript = [user("Task"), calls("one"), results({ one: { type: "text", value: "HOST_RESULT" } })]
const settle = () => new Promise(resolve => setTimeout(resolve, 10))

/** Conversation ids of the original and of its copy. */
const identities = {
  "host id": [{}, { "x-opencode-session-id": "copy", "x-session-affinity": "copy" }],
  "affinity only": [{ "x-opencode-session-id": undefined }, { "x-opencode-session-id": undefined, "x-session-affinity": "copy" }],
  "no id": [{ "x-opencode-session-id": undefined, "x-session-affinity": undefined }, { "x-opencode-session-id": "copy", "x-session-affinity": "copy" }],
} as Record<string, any[]>

for (const engine of ["v2", "v3"] as const) for (const [identity, [original, copy]] of Object.entries(identities))
  for (const state of ["lost", "replayed", "cancelled"]) {
    if (state === "cancelled" && identity !== "host id") continue
    test(`${engine}: a copy of a conversation with a ${state} turn is answered, ${identity}`, async () => {
      const h = await heldCallsFixture(engine, ["one"])
      try {
        await h.send([user("Task")], { headers: original })
        if (state === "cancelled") {
          expect(h.turns.cancel({ sessionId: "host" })).toBe(true)
          await settle()
        } else {
          h.processes[0]!.exit(1)
          await h.responses.get("one")
          await settle()
          expect(lostTurn(h.client, "one")?.state).toBe("waiting")
        }
        if (state === "replayed")
          expect((await deadline(h.send(transcript, { headers: original }))).body).toContain("HOST_RESULT")
        const before = h.prompts.length, known = lostTurn(h.client, "one")?.state

        for (const [index, prompt] of [transcript, [...transcript, user("Another question")]].entries()) {
          const { body } = await deadline(h.send(prompt, { headers: { ...copy, ...(index ? { "x-session-reset": "true" } : {}) } }))
          expect(body).toContain("Earlier tool call: echo")
          expect(body).toContain("HOST_RESULT")
          expect(body).not.toContain("Tool execution was cancelled")
        }
        expect(h.prompts).toHaveLength(before + 2)
        expect(lostTurn(h.client, "one")?.state).toBe(known as any)

        const { body } = await deadline(h.send(transcript, { headers: original }))
        if (state === "lost") expect(body).toContain("HOST_RESULT")
        else expect(body).toBe(LATE)
      } finally { await h.dispose() }
    })
  }

for (const engine of ["v2", "v3"] as const) test(`${engine}: a new question before the lost result was sent does not lose the result`, async () => {
  const h = await heldCallsFixture(engine, ["one"])
  try {
    await h.send([user("Task")])
    h.processes[0]!.exit(1)
    await h.responses.get("one")
    await settle()
    const { body } = await deadline(h.send([...transcript, user("Also this")]))
    expect(body).toContain("User: Task")
    expect(body).toContain("HOST_RESULT")
    expect(body).toEndWith("Also this")
    expect(lostTurn(h.client, "one")?.state).toBe("replayed")
    expect(h.turns.cancel({ sessionId: "host" })).toBe(false)
  } finally { await h.dispose() }
})

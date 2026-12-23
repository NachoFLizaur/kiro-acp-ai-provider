import { expect, test } from "bun:test"
import { V3_FORGOTTEN_SESSION_LIMIT } from "../src/v3-session-registry"
import { retireSession } from "../src/v3-turn-recovery"
import { affinity, assistant, engines, sessionFixture, turn, user } from "./session-choice-fixture"

const refuse = (h: ReturnType<typeof sessionFixture>) => h.handle((m, p) => {
  if (m.method !== "session/load" || m.params.sessionId !== "explicit") return
  const modes = { currentModeId: "someone-else", availableModes: [{ id: "someone-else", name: "Other" }] }
  p.reply(m.id, { sessionId: "explicit", modes, configOptions: [{ id: "mode", currentValue: "someone-else" }] })
  return true
})
const prompt = [user("Q1"), assistant("A1"), user("Q2")]

for (const engine of engines) {
  for (const headers of [affinity("chat"), undefined])
    test(`${engine} tries a refused explicit session once and keeps its replacement, affinity ${!!headers}`, async () => {
      const h = sessionFixture(engine)
      refuse(h)
      try {
        for (let i = 0; i < 3; i++)
          expect((await turn(h.model({ sessionId: "explicit" }), { headers, prompt })).error).toBeUndefined()
        expect(h.log().filter(entry => entry === "load:explicit")).toHaveLength(1)
        expect(h.log().filter(entry => entry === "new")).toHaveLength(1)
        expect(new Set(h.prompts().map(m => m.params.sessionId)).size).toBe(1)
      } finally { await h.dispose() }
    })

  test(`${engine} does not retry a session another conversation already had refused`, async () => {
    const h = sessionFixture(engine)
    refuse(h)
    try {
      for (const id of ["one", "two", "one"])
        expect((await turn(h.model({ sessionId: "explicit" }), { headers: affinity(id), prompt })).error).toBeUndefined()
      expect(h.log().filter(entry => entry === "load:explicit")).toHaveLength(1)
      const [one, two, again] = h.prompts().map(m => m.params.sessionId)
      expect(two).not.toBe(one)
      expect(again).toBe(one)
    } finally { await h.dispose() }
  })
}

test("a reset explicit session stays replaced after many later retirements", async () => {
  const h = sessionFixture("v3")
  try {
    const model = h.model({ sessionId: "explicit" })
    await turn(model, { prompt: [user("Q1")] })
    await turn(model, { headers: { "x-session-reset": "true" }, prompt })
    for (let i = 0; i <= V3_FORGOTTEN_SESSION_LIMIT; i++) await retireSession(h.client, `other-${i}`)
    await turn(model, { prompt })
    expect(h.log().filter(entry => entry === "load:explicit")).toHaveLength(1)
    const ids = h.prompts().map(m => m.params.sessionId)
    expect(ids[0]).toBe("explicit")
    expect(ids[2]).toBe(ids[1])
    await turn(model, { headers: { "x-session-reset": "true" }, prompt })
    expect(h.client.getResidentSession(ids[1])).toBeUndefined()
  } finally { await h.dispose() }
})

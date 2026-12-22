import { expect, test } from "bun:test"
import { affinity, assistant, engines, sessionFixture, turn, user } from "./session-choice-fixture"

const prompt = [user("Q1"), assistant("A1"), user("Q2")]
for (const engine of engines) for (const headers of [affinity("chat"), {}])
  test(`${engine} replaces the explicit session on a reset, affinity ${"x-session-affinity" in headers}`, async () => {
    const h = sessionFixture(engine)
    try {
      const model = h.model({ sessionId: "explicit" })
      await turn(model, { headers, prompt: [user("Q1")] })
      const reset = await turn(model, { headers: { ...headers, "x-session-reset": "true" }, prompt })
      expect(reset.error).toBeUndefined()
      expect(reset.body).toContain("A1")
      expect((await turn(model, { headers, prompt })).error).toBeUndefined()
      const [first, second, third] = h.prompts().map(m => m.params.sessionId)
      expect(first).toBe("explicit")
      expect(second).not.toBe("explicit")
      expect(third).toBe(second)
    } finally { await h.dispose() }
  })

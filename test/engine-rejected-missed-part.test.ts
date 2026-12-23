import { expect, spyOn, test } from "bun:test"
import { loadPersistedSession, loadReplacement } from "../src/session-storage"
import { affinity, assistant, engines, sessionFixture, turn, user } from "./session-choice-fixture"

const first = [user("old question"), assistant("old answer")], exchange = [user("EXTERNAL"), assistant("external answer")]
const next = [...first, ...exchange, user("next")]

for (const engine of engines) {
  for (const restart of [false, true]) test(`${engine}: a missed part that Kiro refused is told again, restart=${restart}`, async () => {
    const h = sessionFixture(engine), headers = affinity("chat")
    let refuse = false
    h.handle((m, p) => {
      if (m.method !== "session/prompt" || !refuse) return
      p.error(m.id, -32603, "The model is overloaded")
      return true
    })
    const client = restart ? h.client.clone() : h.client, ready = spyOn(client, "waitForSessionTools").mockResolvedValue(true)
    try {
      await turn(h.model(), { headers, prompt: first.slice(0, 1) })
      const { seen } = loadPersistedSession(h.cwd, "chat")!
      refuse = true
      const refused = await turn(h.model(), { headers, prompt: next })
      expect(refused.error.message).toContain("overloaded")
      expect(refused.body).toContain("EXTERNAL")
      expect(loadPersistedSession(h.cwd, "chat")?.seen).toEqual(seen)
      refuse = false
      if (restart) await h.client.stop()
      const model = h.model({ client })
      expect((await turn(model, { headers, prompt: next })).body).toBe(refused.body)
      expect((await turn(model, { headers, prompt: [...next, assistant("ok"), user("last")] })).body).toBe("last")
    } finally { ready.mockRestore(); if (restart) await client.stop(); await h.dispose() }
  })

  test(`${engine}: a refused prompt without a missed part and a cancelled one count as delivered`, async () => {
    const h = sessionFixture(engine), headers = affinity("chat"), abort = new AbortController()
    let answer = "end"
    h.handle((m, p) => {
      if (m.method !== "session/prompt" || answer === "end") return
      if (answer === "refuse") p.error(m.id, -32603, "The model is overloaded")
      else { p.reply(m.id, { stopReason: "cancelled" }); abort.abort() }
      return true
    })
    try {
      const model = h.model()
      await turn(model, { headers, prompt: first.slice(0, 1) })
      answer = "refuse"
      await turn(model, { headers, prompt: [...first, user("refused")] })
      answer = "cancel"
      const cancelled = [...first, user("refused"), assistant("Error"), ...exchange, user("stopped")]
      expect((await turn(model, { headers, prompt: cancelled, abortSignal: abort.signal })).body).toContain("EXTERNAL")
      answer = "end"
      expect((await turn(model, { headers, prompt: [...cancelled, assistant("part"), user("next")] })).body).toBe("next")
    } finally { await h.dispose() }
  })

  test(`${engine}: context given by the host clears the mark of a session that replaced an explicit one`, async () => {
    const h = sessionFixture(engine), model = h.model({ sessionId: "explicit" })
    h.handle((m, p) => {
      if (m.method !== "session/load" || m.params.sessionId !== "explicit") return
      p.error(m.id, -32000, "Session not found: explicit")
      return true
    })
    try {
      await turn(model, { prompt: first.slice(0, 1) })
      expect(loadReplacement(h.cwd, "explicit")?.seen?.count).toBe(1)
      await model.injectContext("The user asked EXTERNAL and was told external answer.")
      expect(loadReplacement(h.cwd, "explicit")?.seen).toBeUndefined()
      expect((await turn(model, { prompt: next })).body).toBe("next")
      expect((await turn(model, { prompt: [...next, assistant("ok"), ...exchange, user("last")] })).body).toContain("EXTERNAL")
    } finally { await h.dispose() }
  })
}

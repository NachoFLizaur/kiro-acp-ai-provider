import { expect, spyOn, test } from "bun:test"
import { loadReplacement } from "../src/session-storage"
import { affinity, assistant, engines, sessionFixture, turn, user } from "./session-choice-fixture"

const old = [user("old question"), assistant("old answer")]
const missing = (h: ReturnType<typeof sessionFixture>, refused: Set<string>) => h.handle((m, p) => {
  if (m.method !== "session/load" || !refused.has(m.params.sessionId)) return
  p.error(m.id, -32000, `Session not found: ${m.params.sessionId}`)
  return true
})

for (const lost of [0, 1, 2]) test(`v3: the old history stays cleared when ${lost} later session(s) of a replaced explicit one are lost`, async () => {
  const h = sessionFixture("v3"), refused = new Set(["explicit"]), clients = [h.client]
  missing(h, refused)
  try {
    const first = h.model({ sessionId: "explicit" })
    await turn(first, { prompt: old.slice(0, 1) })
    const cleared: any = await h.client.executeCommand(h.prompts()[0]!.params.sessionId, "clear")
    expect(cleared.success).toBe(true)
    const history = [...old, user("after clear")]
    expect((await turn(first, { prompt: history })).body).toBe("after clear")
    expect(loadReplacement(h.cwd, "explicit")).toMatchObject({ kiroSessionId: cleared.data.sessionId, cleared: true })
    for (let i = 0; i <= lost; i++) {
      await clients.at(-1)!.stop()
      if (i < lost) refused.add(loadReplacement(h.cwd, "explicit")!.kiroSessionId)
      clients.push(h.client.clone())
      history.push(assistant(`answer ${i}`), user(`next ${i}`))
      const { error, body } = await turn(h.model({ client: clients.at(-1)!, sessionId: "explicit" }), { prompt: history })
      expect(error).toBeUndefined()
      expect(body).not.toContain("old question")
      expect(body).toContain(`next ${i}`)
      expect(body.includes("User: after clear")).toBe(i < lost)
      expect(loadReplacement(h.cwd, "explicit")?.cleared).toBe(true)
    }
  } finally { for (const client of clients) await client.stop(); await h.dispose() }
})

for (const engine of engines) for (const lost of [false, true])
  test(`${engine}: a saved replacement does not change the session of an affinity, replacement lost=${lost}`, async () => {
    const h = sessionFixture(engine), client = h.client.clone(), refused = new Set(["explicit"])
    const ready = spyOn(client, "waitForSessionTools").mockResolvedValue(true)
    missing(h, refused)
    try {
      await turn(h.model({ sessionId: "explicit" }), { prompt: old.slice(0, 1) })
      const replacement = h.prompts()[0]!.params.sessionId
      await h.client.stop()
      refused.clear()
      if (lost) refused.add(replacement)
      const model = h.model({ client, sessionId: "explicit" })
      await turn(model, { prompt: [...old, user("next")] })
      expect(h.prompts().at(-1)!.params.sessionId === replacement).toBe(!lost)
      const current = h.prompts().at(-1)!.params.sessionId
      await turn(model, { headers: affinity("chat"), prompt: [user("another conversation")] })
      expect(h.prompts().at(-1)!.params.sessionId).toBe("explicit")
      await turn(model, { prompt: [...old, user("next"), assistant("ok"), user("last")] })
      expect(h.prompts().at(-1)!.params).toMatchObject({ sessionId: current, prompt: [{ type: "text", text: "last" }] })
    } finally { ready.mockRestore(); await client.stop(); await h.dispose() }
  })

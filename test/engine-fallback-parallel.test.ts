import { afterEach, expect, spyOn, test } from "bun:test"
import { ACPClient } from "../src/acp-client"
import { engineDefaults, engineFor } from "../src/kiro-engine"
import { resetEngineCompatibility } from "../src/engine-selection"
import { affinity, sessionFixture, turn, user } from "./session-choice-fixture"
import { deadline } from "./v3-call-fixture"

const initial = engineDefaults.value
afterEach(() => { engineDefaults.value = initial; resetEngineCompatibility() })

for (const ids of [["chat", "chat"], ["one", "two"]]) for (const sessionId of [undefined, "explicit"])
  test(`requests waiting while the engine falls back to v2 are answered, affinities=${ids}, explicit=${!!sessionId}`, async () => {
    const h = sessionFixture("v3"), warning = spyOn(console, "warn").mockImplementation(() => {})
    const ready = spyOn(ACPClient.prototype, "waitForSessionTools").mockResolvedValue(true)
    engineDefaults.value = "v3"
    h.handle((m, p) => {
      if (m.method !== "initialize" || !p.argv.includes("v3")) return
      setTimeout(() => p.reply(m.id, { protocolVersion: 1, agentCapabilities: {} }), 5)
      return true
    })
    const client = new ACPClient({ cwd: h.cwd, agent: "code" })
    try {
      const results = await deadline(Promise.all(ids.map(id =>
        turn(h.model({ client, sessionId }), { headers: affinity(id), prompt: [user(id)] }))), 3000)
      expect(engineFor(client).id).toBe("v2")
      for (const result of results) expect(result.error).toBeUndefined()
      expect(h.prompts()).toHaveLength(2)
      expect((await deadline(turn(h.model({ client, sessionId }), { headers: affinity(ids[0]), prompt: [user("next")] }), 3000)).error).toBeUndefined()
    } finally { await client.stop(); ready.mockRestore(); warning.mockRestore(); await h.dispose() }
  })

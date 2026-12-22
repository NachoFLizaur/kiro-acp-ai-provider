import { afterEach, expect, spyOn, test } from "bun:test"
import { ACPClient } from "../src/acp-client"
import { resetEngineCompatibility } from "../src/engine-selection"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { engineDefaults } from "../src/kiro-engine"
import { affinity, turn, user } from "./session-choice-fixture"
import { v3Harness } from "./v3-fixtures"

const engine = engineDefaults.value
afterEach(() => { engineDefaults.value = engine; resetEngineCompatibility() })

test("a first request that falls back to v2 and fails leaves no tools file", async () => {
  const h = v3Harness(), warning = spyOn(console, "warn").mockImplementation(() => {})
  h.handle((m, p) => {
    if (m.method === "initialize" && p.argv.includes("v3")) {
      p.reply(m.id, { protocolVersion: 1, agentCapabilities: {} })
      return true
    }
    if (m.method === "session/load") { p.error(m.id, -32603, "database is locked"); return true }
  })
  engineDefaults.value = "v3"
  const client = new ACPClient({ cwd: h.cwd, agent: "code" })
  try {
    const model = new KiroACPLanguageModel("model", { client, sessionId: "explicit", stall: { afterMs: 0 } })
    const { error } = await turn(model, { headers: affinity("chat"), prompt: [user("hi")] })
    expect(error.message).toContain("database is locked")
    expect(client.getEngineStatus().engine).toBe("v2")
    expect([...Reflect.get(client, "sessionToolsFiles")]).toEqual([])
  } finally { await client.stop(); warning.mockRestore(); await h.dispose() }
})

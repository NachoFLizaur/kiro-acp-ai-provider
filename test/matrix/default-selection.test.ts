import { expect, spyOn, test } from "bun:test"
import { ACPClient } from "../../src/acp-client"
import { createKiroAcp } from "../../src/kiro-acp-provider"
import { engineFor } from "../../src/kiro-engine"
import { resetEngineCompatibility } from "../../src/engine-selection"
import { productionDefault, testDefaultMode } from "../setup/engine-default"
import { failureFixture } from "../failure-fixtures"

const expected = testDefaultMode === "real" ? productionDefault : "v2"

test("the preload pin is distinct from the production default for client and provider construction", async () => {
  const client = new ACPClient({ cwd: process.cwd() }), provider = createKiroAcp()
  try {
    expect(engineFor(client).id).toBe(expected)
    expect(engineFor(provider.getClient()).id).toBe(expected)
    expect(client.getOptions().engine).toBeUndefined()
  } finally { await client.stop(); await provider.shutdown() }
})

test("a v2-only main-test peer works under the production default through classified fallback", async () => {
  resetEngineCompatibility()
  const h = failureFixture(), warning = spyOn(console, "warn").mockImplementation(() => {})
  try {
    await h.client.start()
    const session = await h.client.createSession()
    expect(engineFor(h.client).id).toBe("v2")
    expect(session.sessionId).toBeDefined()
    expect(h.spawn).toHaveBeenCalledTimes(expected === "v3" ? 2 : 1)
    expect(warning).toHaveBeenCalledTimes(expected === "v3" ? 1 : 0)
  } finally { warning.mockRestore(); await h.dispose(); resetEngineCompatibility() }
})

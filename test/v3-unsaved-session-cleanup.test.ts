import { expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { getXdgDataHome, loadPersistedSession } from "../src/session-storage"
import { affinity, assistant, sessionFixture, turn, user } from "./session-choice-fixture"

for (const explicit of [undefined, "explicit"]) test(`sessions whose mapping cannot be saved do not pile up, explicit=${explicit}`, async () => {
  const h = sessionFixture("v3")
  const data = join(getXdgDataHome(), "kiro-acp-ai-provider")
  mkdirSync(data, { recursive: true })
  writeFileSync(join(data, "sessions"), "not a directory")
  try {
    const model = h.model({ sessionId: explicit })
    for (let i = 0; i < 3; i++)
      expect((await turn(model, { headers: affinity("chat"), prompt: [user("Q1"), assistant("A1"), user("Q2")] })).error).toBeUndefined()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(loadPersistedSession(h.cwd, "chat")).toBeNull()
    const resident = h.prompts().map(m => m.params.sessionId).filter(id => h.client.getResidentSession(id))
    expect(resident).toEqual(explicit ? [explicit, explicit, explicit] : [])
    expect(h.log().filter(entry => entry === "new")).toHaveLength(explicit ? 0 : 3)
  } finally { await h.dispose() }
})

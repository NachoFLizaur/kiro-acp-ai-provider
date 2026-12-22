import { expect, test } from "bun:test"
import { loadPersistedSession, persistSession } from "../src/session-storage"
import { affinity, assistant, sessionFixture, turn, user } from "./session-choice-fixture"

for (const agentName of ["code", undefined]) test(`agentless v2 loads a saved session only when no agent saved it: ${agentName}`, async () => {
  const h = sessionFixture("v2", { agent: undefined })
  persistSession(h.cwd, "saved", "chat", agentName, "v2")
  try {
    const prompt = [user("Q1"), assistant("A1"), user("Q2")]
    const result = await turn(h.model(), { tools: undefined, headers: affinity("chat"), prompt })
    expect(result.error).toBeUndefined()
    expect(h.log().includes("load:saved")).toBe(agentName === undefined)
    expect(result.body.includes("A1")).toBe(agentName !== undefined)
    expect(loadPersistedSession(h.cwd, "chat")?.agentName).toBeUndefined()
  } finally { await h.dispose() }
})

import { expect, test } from "bun:test"
import { loadPersistedSession } from "../src/session-storage"
import { affinity, assistant, sessionFixture, turn, user } from "./session-choice-fixture"

const prompt = [user("Q1"), assistant("A1"), user("Q2")]
const failLoad = (h: ReturnType<typeof sessionFixture>, error: unknown) => h.handle((m, p) => {
  if (m.method !== "session/load" || m.params.sessionId !== "explicit") return
  p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error }) + "\n")
  return true
})

for (const error of [
  { code: -32603, message: "Internal error", data: "Failed to start session: Session not found: explicit" },
  { code: -32000, message: "Session not found" },
]) test(`v2 replaces an explicit session kiro-cli no longer knows (${error.code})`, async () => {
  const h = sessionFixture("v2")
  failLoad(h, error)
  try {
    for (const headers of [affinity("chat"), affinity("chat"), undefined, undefined]) {
      const result = await turn(h.model({ sessionId: "explicit" }), { headers, prompt })
      expect(result.error).toBeUndefined()
    }
    expect(h.log().filter(entry => entry === "load:explicit")).toHaveLength(1)
    expect(h.log().filter(entry => entry === "new")).toHaveLength(2)
    expect(h.prompts()[0].params.prompt[0].text).toContain("A1")
    expect(h.processes).toHaveLength(1)
  } finally { await h.dispose() }
})

for (const error of [
  { code: -32603, message: "Internal error", data: "Failed to start session: database is locked: explicit" },
  { code: -32603, message: "Internal error", data: "Failed to start session: Session not found: another" },
  { code: -32603, message: "Internal error" },
]) test(`v2 still reports a load failure that does not name the session as missing: ${error.data}`, async () => {
  const h = sessionFixture("v2")
  failLoad(h, error)
  try {
    const result = await turn(h.model({ sessionId: "explicit" }), { headers: affinity("chat"), prompt })
    expect(result.error?.message).toContain("Internal error")
    expect(h.log()).toEqual(["load:explicit"])
  } finally { await h.dispose() }
})

test("v2 does not load an explicit session its record ties to the other engine", async () => {
  const h = sessionFixture("v2")
  h.save("explicit", "chat", "v3")
  try {
    expect((await turn(h.model({ sessionId: "explicit" }), { headers: affinity("chat"), prompt })).error).toBeUndefined()
    expect(h.log()).toEqual(["new", "prompt:session-1"])
    expect(loadPersistedSession(h.cwd, "chat")).toMatchObject({ engine: "v2", supersededSessionId: "explicit" })
  } finally { await h.dispose() }
})

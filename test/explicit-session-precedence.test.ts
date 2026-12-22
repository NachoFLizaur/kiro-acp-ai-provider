import { expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { ACPClient } from "../src/acp-client"
import { hashPromptMessages } from "../src/session-affinity"
import {
  getSessionFilePath,
  loadClearBoundary,
  loadPersistedSession,
  persistPromptHashes
} from "../src/session-storage"
import { affinity, assistant, engines, sessionFixture, turn, user } from "./session-choice-fixture"

const quietBridge = () => {
  const ready = ACPClient.prototype.waitForSessionTools
  ACPClient.prototype.waitForSessionTools = async () => true
  return () => { ACPClient.prototype.waitForSessionTools = ready }
}

for (const engine of engines) {
  test(`${engine} loads the explicit session despite an unrelated saved conversation`, async () => {
    const h = sessionFixture(engine)
    h.save("unrelated", "chat")
    try {
      const model = h.model({ sessionId: "explicit" })
      for (const text of ["Q1", "Q2"]) expect((await turn(model, { headers: affinity("chat"), prompt: [user(text)] })).error).toBeUndefined()
      expect(h.log().filter(entry => entry.startsWith("prompt"))).toEqual(["prompt:explicit", "prompt:explicit"])
      expect(h.log()).not.toContain("load:unrelated")
      expect(loadPersistedSession(h.cwd, "chat")?.kiroSessionId).toBe("explicit")
      expect(loadPersistedSession(h.cwd, "chat")?.supersededSessionId).toBeUndefined()
    } finally { await h.dispose() }
  })

  test(`${engine} uses the replacement once the saved conversation records the explicit session as superseded`, async () => {
    const h = sessionFixture(engine)
    h.save("replacement", "chat")
    const path = getSessionFilePath(h.cwd, "chat"), saved = JSON.parse(readFileSync(path, "utf8"))
    writeFileSync(path, JSON.stringify({
      ...saved, agentName: engine === "v2" ? h.client.getAgentName() : saved.agentName, supersededSessionId: "explicit"
    }))
    try {
      expect((await turn(h.model({ sessionId: "explicit" }), { headers: affinity("chat"), prompt: [user("Q")] })).error).toBeUndefined()
      expect(h.log()).toEqual(["load:replacement", "prompt:replacement"])
    } finally { await h.dispose() }
  })

  for (const proof of ["diverged", "missing"]) test(`${engine} does not reset the explicit session on ${proof} history of an unrelated conversation`, async () => {
    const h = sessionFixture(engine), restore = quietBridge(), provider = h.provider("explicit")
    h.save("unrelated", "chat")
    if (proof === "diverged") persistPromptHashes(h.cwd, "chat", hashPromptMessages([user("something else")]))
    const path = getSessionFilePath(h.cwd, "chat").replace(/\.json$/, ".prompt.json")
    if (proof === "diverged")
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), cleared: true, clearPrefix: [], clearStart: "a".repeat(40) }))
    try {
      const prompt = [user("Q1"), assistant("A1"), user("Q2")], model = provider("model")
      const first = await turn(model, { headers: affinity("chat"), prompt })
      expect(first.error).toBeUndefined()
      expect(h.log()).toEqual(["load:explicit", "prompt:explicit"])
      expect(first.body).toBe("Q2")
      expect(loadClearBoundary(h.cwd, "chat")).toBeUndefined()
      prompt.push(assistant("A2"), user("Q3"))
      expect((await turn(model, { headers: affinity("chat"), prompt })).body).toBe("Q3")
      expect(h.log().filter(entry => entry === "new")).toEqual([])
      if (engine === "v2") return
      await turn(model, { headers: affinity("chat"), prompt: [user("edited"), assistant("A1"), user("Q2")] })
      expect(h.log().filter(entry => entry === "new")).toHaveLength(1)
    } finally { await provider.shutdown(); restore(); await h.dispose() }
  })
}

test("a clear marker still filters history when the explicit session it does not belong to is refused", async () => {
  const h = sessionFixture("v3"), provider = h.provider("explicit")
  h.save("unrelated", "chat")
  const old = [user("OLD"), assistant("OLD ANSWER")]
  persistPromptHashes(h.cwd, "chat", [])
  const path = getSessionFilePath(h.cwd, "chat").replace(/\.json$/, ".prompt.json"), hashes = hashPromptMessages([...old, user("NEW")])
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), cleared: true, clearPrefix: hashes.slice(0, 2), clearStart: hashes[2] }))
  h.handle((m, p) => {
    if (m.method !== "session/load" || m.params.sessionId !== "explicit") return
    p.error(m.id, -32000, "Session not found"); return true
  })
  try {
    const result = await turn(provider("model"), { headers: affinity("chat"), prompt: [...old, user("NEW"), assistant("NEW ANSWER"), user("NEXT")] })
    expect(result.error).toBeUndefined()
    expect(result.body).toContain("NEW ANSWER")
    expect(result.body).not.toContain("OLD")
  } finally { await provider.shutdown(); await h.dispose() }
})

for (const engine of engines) test(`${engine} saves no mapping when the explicit session is loaded without an affinity`, async () => {
  const h = sessionFixture(engine)
  h.save("other", "_default")
  try {
    expect((await turn(h.model({ sessionId: "explicit" }), { prompt: [user("Q")] })).error).toBeUndefined()
    expect(h.log()).toEqual(["load:explicit", "prompt:explicit"])
    expect(loadPersistedSession(h.cwd, "_default")?.kiroSessionId).toBe("other")
  } finally { await h.dispose() }
})

import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { getSessionFilePath } from "../src/session-storage"
import { affinity, assistant, engines, sessionFixture, turn, user } from "./session-choice-fixture"

const history = (question: string) => [user("Q1"), assistant("A1"), user(question)]

for (const engine of engines) for (const headers of [affinity("chat"), affinity("team/a"), undefined])
  test(`${engine} refuses again after replacing a missing explicit session, affinity=${headers?.["x-session-affinity"]}`, async () => {
    const h = sessionFixture(engine), paths = new Set<string>(), create = h.client.createSessionToolsFilePath.bind(h.client)
    h.client.createSessionToolsFilePath = id => { const path = create(id); paths.add(path); return path }
    h.handle((m, p) => {
      if (m.method !== "session/load" || m.params.sessionId !== "explicit") return
      p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: {
        code: -32603, message: "Internal error", data: "Failed to start session: Session not found: explicit" } }) + "\n")
      return true
    })
    try {
      const model = h.model({ sessionId: "explicit", contextWindow: 10_000 })
      for (let attempt = 1; attempt <= 3; attempt++) {
        const { error } = await turn(model, { headers, prompt: history("x".repeat(50_000)) })
        expect(error?.data?.reason).toBe("replay-protected-content-too-large")
        expect(h.log()).toEqual(["load:explicit", ...Array(attempt).fill("new")])
        expect([...paths].filter(existsSync)).toEqual([])
        if (headers) expect(existsSync(getSessionFilePath(h.cwd, headers["x-session-affinity"]))).toBe(false)
      }
      expect((await turn(model, { headers, prompt: history("Q2") })).error).toBeUndefined()
      expect(h.log()).toHaveLength(6)
      expect(h.prompts()[0].params.prompt[0].text).toContain("A1")
      expect((await turn(model, { headers, prompt: [...history("Q2"), assistant("A2"), user("Q3")] })).error).toBeUndefined()
      expect(h.prompts()[1].params.sessionId).toBe(h.prompts()[0].params.sessionId)
      expect(h.prompts()[1].params.prompt[0].text).not.toContain("A1")
    } finally { await h.dispose() }
  })

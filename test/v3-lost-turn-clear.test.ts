import { expect, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { loadPersistedSession } from "../src/session-storage"
import { calls, heldCallsFixture, results, tools, user } from "./held-calls-fixture"
import { deadline } from "./v3-call-fixture"

const transcript = [user("OLD TASK"), calls("one"), results({ one: { type: "text", value: "HOST OUTPUT" } })]
const settle = () => new Promise(resolve => setTimeout(resolve, 10))

for (const explicit of [false, true]) for (const refused of ["never", "by its model", "by another model"])
  test(`a lost turn cleared before its retry stays cleared, explicit session=${explicit}, refused ${refused}`, async () => {
    const h = await heldCallsFixture("v3", ["one"])
    try {
      const config = Reflect.get(h.model, "config")
      config.contextWindow = 10_000
      if (explicit) config.sessionId = "explicit"
      await h.send([user("OLD TASK")])
      const { sessionId } = h.prompts[0]
      h.processes[0]!.notify("session/update", { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
      await settle()
      const other = new KiroACPLanguageModel("model", { ...config, client: h.client, turns: h.turns })
      const large: any = { tools, headers: { "x-session-affinity": "conversation", "x-opencode-session-id": "host" },
        prompt: [user("x".repeat(50_000)), ...transcript.slice(1)] }
      if (refused !== "never") await expect((refused === "by its model" ? h.model : other).doStream(large))
        .rejects.toMatchObject({ data: { reason: "replay-protected-content-too-large" } })
      const cleared = (await h.client.executeCommand(sessionId, "clear")).data!.sessionId as string
      expect(h.turns.cancel({ sessionId: "host" })).toBe(false)
      expect((await deadline(h.send(transcript))).body).toBe("[late tool result]")
      expect(h.prompts).toHaveLength(1)
      const { parts, body } = await deadline(h.send([...transcript, user("NEW QUESTION")]))
      expect(parts.some(part => part.type === "error")).toBe(false)
      expect(body).toContain("NEW QUESTION")
      expect(body).not.toContain("OLD TASK")
      expect(body).not.toContain("HOST OUTPUT")
      expect(h.prompts[1].sessionId).not.toBe(sessionId)
      if (loadPersistedSession(h.cwd, "conversation")) expect(h.prompts[1].sessionId).toBe(cleared)
    } finally { await h.dispose() }
  })

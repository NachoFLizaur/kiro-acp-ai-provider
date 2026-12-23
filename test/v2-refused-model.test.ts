import { expect, test } from "bun:test"
import { affinity, sessionFixture, turn, user } from "./session-choice-fixture"

test("v2 does not send a prompt to the old model when Kiro refuses the new one", async () => {
  const h = sessionFixture("v2"), request = { headers: affinity("chat"), prompt: [user("hi")] }
  let refuse = true
  h.handle((m, p) => {
    if (m.method === "_kiro.dev/commands/execute") {
      p.reply(m.id, { success: !refuse, message: refuse ? "Unknown model: model" : "Model changed to model" })
      return true
    }
    if (m.method !== "session/new") return
    p.reply(m.id, {
      sessionId: `session-${m.id}`,
      modes: { currentModeId: "code", availableModes: [p.mode] },
      models: { currentModelId: "cheap", availableModels: [] }
    })
    return true
  })
  try {
    const { error } = await turn(h.model(), request)
    expect(error?.data?.reason).toBe("model-not-confirmed")
    expect(error.message).toContain("Unknown model: model")
    expect(h.prompts()).toHaveLength(0)
    refuse = false
    expect((await turn(h.model(), request)).error).toBeUndefined()
    expect(h.messages().filter(m => m.method === "_kiro.dev/commands/execute")).toHaveLength(2)
    expect(h.prompts()).toHaveLength(1)
  } finally { await h.dispose() }
})

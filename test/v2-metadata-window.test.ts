import { expect, test } from "bun:test"
import { failureFixture } from "./failure-fixtures"

test("a v2 metadata update without a valid window keeps the known one", async () => {
  const h = failureFixture({ engine: "v2" })
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    const notify = (update: object) => h.processes[0].notify("_kiro.dev/metadata", { sessionId, ...update })
    notify({ contextWindow: 0 })
    expect(h.client.getContextWindow(sessionId)).toBeUndefined()
    notify({ contextWindow: 300 })
    for (const update of [{ contextUsagePercentage: 1 }, { contextWindow: -1 }, { contextWindow: "300" }]) {
      notify(update)
      expect(h.client.getContextWindow(sessionId)).toBe(300)
    }
    notify({ contextUsagePercentage: 2, contextWindow: 400 })
    expect(h.client.getMetadata(sessionId)).toMatchObject({ contextUsagePercentage: 2, contextWindow: 400 })
  } finally { await h.dispose() }
})

test("a v2 metadata update after a model change does not bring back the old model's window", async () => {
  const h = failureFixture({ engine: "v2" })
  h.handle((m, p) => {
    if (m.method !== "_kiro.dev/commands/execute") return
    p.reply(m.id, { success: true, message: "" })
    return true
  })
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    const notify = (update: object) => h.processes[0].notify("_kiro.dev/metadata", { sessionId, ...update })
    notify({ contextWindow: 300 })
    await h.client.setModel(sessionId, "other")
    notify({ contextUsagePercentage: 1 })
    expect(h.client.getContextWindow(sessionId)).toBeUndefined()
    notify({ contextWindow: 500 })
    notify({ contextUsagePercentage: 2 })
    expect(h.client.getContextWindow(sessionId)).toBe(500)
  } finally { await h.dispose() }
})

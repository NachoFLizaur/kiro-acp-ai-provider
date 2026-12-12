import { expect, test } from "bun:test"
import { failureFixture } from "./failure-fixtures"

test("v2 sessions do not retain v3 resident bridge paths", async () => {
  const h = failureFixture()
  h.handle((m, p) => {
    if (m.method !== "session/load") return
    p.reply(m.id, { sessionId: m.params.sessionId, modes: { currentModeId: h.client.getAgentName(), availableModes: [] }, models: { currentModelId: "model", availableModels: [] } })
    return true
  })
  try {
    await h.client.start()
    const path = h.client.createSessionToolsFilePath("v2")
    const session = await h.client.createSessionWithToolsPath(path)
    expect(Reflect.get(h.client, "sessionBridgePaths").size).toBe(0)
    await h.client.loadSession(session.sessionId, path)
    expect(Reflect.get(h.client, "sessionBridgePaths").size).toBe(0)
    expect(Reflect.get(h.client, "sessionMcpEntries").get(session.sessionId)).toHaveLength(1)
  } finally { await h.dispose() }
})

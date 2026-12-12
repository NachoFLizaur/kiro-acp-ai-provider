import { expect, test } from "bun:test"
import { v3Harness } from "./v3-fixtures"

test("abandonment clears every session container and instruction proof, not another session", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const a = await h.client.createSession(), b = await h.client.createSession()
    const names = ["metadata", "modeErrors", "restoreFailures", "bridgeErrors", "loadedSessions", "closingSessions", "loadingSessions", "sessions", "configUpdates", "sessionUsage", "sessionToolTags", "sessionBridgePaths", "sessionMcpEntries", "sessionTools", "modeRestorations", "ownedSessions", "promptCallbacks", "promptTokens"]
    for (const name of names) {
      const container = Reflect.get(h.client, name)
      if (container instanceof Map) { container.set(a.sessionId, {}); container.set(b.sessionId, {}) }
      if (container instanceof Set) { container.add(a.sessionId); container.add(b.sessionId) }
    }
    const token = h.client.openInstructionDelivery(a.sessionId, "instructions")
    h.client.acknowledgeInstructionDelivery(token, "end_turn")
    expect(h.client.needsInstructions(a.sessionId, "instructions")).toBe(false)
    await h.client.abandonSession(a.sessionId)
    for (const name of names) {
      const container = Reflect.get(h.client, name)
      if (container instanceof Map || container instanceof Set) {
        expect(container.has(a.sessionId)).toBe(false)
        expect(container.has(b.sessionId)).toBe(true)
      }
    }
    expect(h.client.needsInstructions(a.sessionId, "instructions")).toBe(true)
  } finally { await h.dispose() }
})

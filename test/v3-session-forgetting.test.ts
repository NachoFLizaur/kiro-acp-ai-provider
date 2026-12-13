import { expect, test } from "bun:test"
import { v3Harness } from "./v3-fixtures"

test("closing forgets the owned session and delivery tokens without clearing another session", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const a = await h.client.createSession(), b = await h.client.createSession()
    const aToken = h.client.openInstructionDelivery(a.sessionId, "instructions")
    const bToken = h.client.openInstructionDelivery(b.sessionId, "instructions")
    expect(h.client.acknowledgeInstructionDelivery(bToken, "end_turn")).toBe(true)
    await h.client.closeSession(a.sessionId)
    expect(h.client.getResidentSession(a.sessionId)).toBeUndefined()
    expect(h.client.getResidentSession(b.sessionId)?.sessionId).toBe(b.sessionId)
    expect(h.client.acknowledgeInstructionDelivery(aToken, "end_turn")).toBe(false)
    expect(h.client.needsInstructions(a.sessionId, "instructions")).toBe(true)
    expect(h.client.needsInstructions(b.sessionId, "instructions")).toBe(false)
    for (const name of ["metadata", "sessionMcpEntries", "sessionTools", "promptCallbacks", "promptTokens"]) {
      expect((Reflect.get(h.client, name) as Map<string, unknown>).has(a.sessionId)).toBe(false)
    }
    await expect(h.client.prompt({ sessionId: a.sessionId, prompt: [], onUpdate() {} })).rejects.toThrow("session was closed")
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toEqual([])
  } finally { await h.dispose() }
})

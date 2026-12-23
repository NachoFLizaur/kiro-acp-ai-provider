import { expect, test } from "bun:test"
import { heldCallsFixture, user } from "./held-calls-fixture"

test("evicting the oldest settled turn releases its call and closes its one-shot session", async () => {
  const h = await heldCallsFixture("v3", ["call-0"])
  try {
    for (let index = 0; index < 65; index++) {
      const id = `call-${index}`
      h.next((_, process) => { h.announce([id], process); void h.hold(id) })
      const { parts } = await h.send([user("task")], { headers: { "x-session-affinity": undefined as any, "x-opencode-session-id": `host-${index}` } })
      expect(parts.some(part => part.type === "tool-call" && part.toolCallId === id)).toBe(true)
      h.settle()
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    const oldest = h.prompts[0].sessionId, pending = Reflect.get(h.model, "pendingTurns") as Map<string, unknown>
    expect(pending.size).toBe(64)
    expect(pending.has(oldest)).toBe(false)
    expect(h.cancelled).toEqual(["call-0"])
    expect((await h.responses.get("call-0")).code).toBe("TOOL_CANCELLED")
    expect(h.client.getIPCServer()!.getPendingCount()).toBe(64)
    const prompted = h.prompts.map(prompt => prompt.sessionId)
    const closed = h.processes[0]!.messages.filter(message => message.method === "session/close").map(message => message.params.sessionId)
    expect(closed.filter(id => prompted.includes(id))).toEqual([oldest])
  } finally { await h.dispose() }
})

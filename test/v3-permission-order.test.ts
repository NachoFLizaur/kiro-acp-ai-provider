import { expect, test } from "bun:test"
import { permissionFixture } from "./v3-permission-fixtures"

test("a foreign permission is denied before its turn is cancelled and its session closed", async () => {
  const h = await permissionFixture()
  try {
    h.handle(m => m.method === "session/prompt")
    const running = h.client.prompt({ sessionId: h.session.sessionId, prompt: [], onUpdate() {} }).catch(error => error)
    const before = h.processes[0]!.messages.length
    const foreign = { _meta: { kiro: { mcpTool: { identity: { serverName: "foreign" } } } } }
    expect(h.decide(foreign)).toEqual({ outcome: { outcome: "selected", optionId: "reject" } })
    expect(await running).toBeInstanceOf(Error)
    const sent = h.processes[0]!.messages.slice(before)
    expect(sent.map(m => m.method ?? "permission reply")).toEqual(["permission reply", "session/cancel", "session/close"])
    expect(h.client.sessionUsable(h.session.sessionId, "prompt")).toBe(false)
  } finally { await h.dispose() }
})

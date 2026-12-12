import { afterEach, expect, spyOn, test } from "bun:test"
import { ACPClient } from "../src/acp-client"
import { KiroModeError } from "../src/kiro-engine"
import { v3Harness } from "./v3-fixtures"

const spies: Array<{ mockRestore(): void }> = []
afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore() })

test("configured v3 clients reject foreign modes before sending", async () => {
  const h = v3Harness()
  h.handle((m, p) => { if (m.method !== "session/set_mode") return; p.reply(m.id, { currentModeId: m.params.modeId }); return true })
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    await expect(h.client.setMode(sessionId, "vibe")).rejects.toBeInstanceOf(KiroModeError)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/set_mode")).toHaveLength(0)
    await h.client.setMode(sessionId, h.client.getAgentName()!)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/set_mode").map(m => m.params)).toEqual([{ sessionId, modeId: h.client.getAgentName() }])
  } finally { await h.dispose() }
})

test.each([{ engine: "v2" as const, agent: "code" }])("legacy mode selection remains available (%j)", async (options) => {
  const client = new ACPClient({ cwd: process.cwd(), ...options })
  const send = spyOn(client as any, "sendRequest").mockResolvedValue({})
  spies.push(send)
  await client.setMode("session", "other")
  expect(send.mock.calls).toEqual([["session/set_mode", { sessionId: "session", modeId: "other" }]])
})

test("agentless v3 mode selection requires a registered session and confirmation", async () => {
  const h = v3Harness({ agent: undefined })
  h.handle((m, p) => { if (m.method !== "session/set_mode") return; p.reply(m.id, { currentModeId: m.params.modeId }); return true })
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    await h.client.setMode(sessionId, "other")
    expect(h.client.getResidentSession(sessionId)?.modes.currentModeId).toBe("other")
  } finally { await h.dispose() }
})

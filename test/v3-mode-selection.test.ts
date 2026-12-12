import { afterEach, expect, spyOn, test } from "bun:test"
import { ACPClient } from "../src/acp-client"
import { KiroModeError } from "../src/kiro-engine"

const spies: Array<{ mockRestore(): void }> = []
afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore() })

test("configured v3 clients reject foreign modes before sending", async () => {
  const client = new ACPClient({ cwd: process.cwd(), engine: "v3", agent: "code" })
  const send = spyOn(client as any, "sendRequest").mockResolvedValue({})
  spies.push(send)
  await expect(client.setMode("session", "vibe")).rejects.toBeInstanceOf(KiroModeError)
  expect(send).not.toHaveBeenCalled()
  await client.setMode("session", client.getAgentName()!)
  expect(send.mock.calls).toEqual([["session/set_mode", { sessionId: "session", modeId: client.getAgentName() }]])
})

test.each([{ engine: "v2" as const, agent: "code" }, { engine: "v3" as const }])("unconfigured or legacy mode selection remains available (%j)", async (options) => {
  const client = new ACPClient({ cwd: process.cwd(), ...options })
  const send = spyOn(client as any, "sendRequest").mockResolvedValue({})
  spies.push(send)
  await client.setMode("session", "other")
  expect(send.mock.calls).toEqual([["session/set_mode", { sessionId: "session", modeId: "other" }]])
})

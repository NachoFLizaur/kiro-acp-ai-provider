import { afterEach, expect, test } from "bun:test"
import { v3Harness } from "./v3-fixtures"

const cleanups: Array<() => unknown> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

async function changeMode(agent: string | undefined, currentModeId: string, method = "session/update") {
  const h = v3Harness({ engine: "v2", agent })
  cleanups.push(() => h.dispose())
  await h.client.start()
  const { sessionId } = await h.client.createSession()
  h.processes[0]!.notify(method, { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId } })
  await Bun.sleep(20)
  const error = await h.client.prompt({ sessionId, prompt: [], onUpdate() {} }).then(() => undefined, (error: any) => error)
  return { error, prompts: h.processes[0]!.messages.filter(m => m.method === "session/prompt") }
}

for (const method of ["session/update", "_kiro.dev/session/update"])
  test(`a v2 session that leaves the private agent accepts no prompt: ${method}`, async () => {
    const { error, prompts } = await changeMode("code", "kiro_default", method)
    expect(error?.reason).toBe("agent-isolation")
    expect(error?.message).toContain('switched away from the private agent "code"')
    expect(prompts).toEqual([])
  })

test("a v2 mode update that names the private agent changes nothing", async () => {
  const { error, prompts } = await changeMode("code", "code")
  expect(error).toBeUndefined()
  expect(prompts).toHaveLength(1)
})

test("an agentless v2 session may change its mode", async () => {
  const { error, prompts } = await changeMode(undefined, "kiro_planner")
  expect(error).toBeUndefined()
  expect(prompts).toHaveLength(1)
})

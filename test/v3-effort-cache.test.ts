import { expect, test } from "bun:test"
import { failureFixture } from "./v3-failure-fixtures"

test("v3 skips unchanged effort but sends changes after config updates", async () => {
  const h = failureFixture({ engine: "v3" })
  const config = (value: string) => [{ id: "effortLevel", currentValue: value, options: [{ value: "low" }, { value: "high" }] }]
  h.handle((m, p) => {
    if (m.method !== "session/set_config_option") return
    p.reply(m.id, { configOptions: config(m.params.value) }); return true
  })
  try {
    await h.client.start()
    const session = await h.client.createSession()
    h.processes[0].notify("session/update", { sessionId: session.sessionId, update: { sessionUpdate: "config_option_update", configOptions: config("low") } })
    await h.client.setEffort(session.sessionId, "low")
    expect(h.processes[0].messages.filter((m: any) => m.method === "session/set_config_option")).toHaveLength(0)
    await h.client.setEffort(session.sessionId, "high")
    await h.client.setEffort(session.sessionId, "high")
    expect(h.processes[0].messages.filter((m: any) => m.method === "session/set_config_option")).toHaveLength(1)
    h.processes[0].notify("session/update", { sessionId: session.sessionId, update: { sessionUpdate: "config_option_update", configOptions: config("low") } })
    await h.client.setEffort(session.sessionId, "high")
    expect(h.processes[0].messages.filter((m: any) => m.method === "session/set_config_option")).toHaveLength(2)
  } finally { await h.dispose() }
})

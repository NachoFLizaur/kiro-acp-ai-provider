import { expect, test } from "bun:test"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

test("a newer config notification wins over an older setter reply", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const session = await h.client.createSession()
    h.handle((m, p) => {
      if (m.method !== "session/set_config_option") return
      p.notify("session/update", { sessionId: session.sessionId, update: { sessionUpdate: "config_option_update", configOptions: v3ConfigOptions("model", "low") } })
      p.reply(m.id, { configOptions: v3ConfigOptions("model", "high") })
      return true
    })
    await h.client.setEffort(session.sessionId, "high")
    expect((await h.client.requestEffortOptions(session.sessionId))?.baselineEffort).toBe("low")
    await h.client.setEffort(session.sessionId, "high")
    expect(h.processes[0]!.messages.filter(m => m.method === "session/set_config_option")).toHaveLength(2)
  } finally { await h.dispose() }
})

test("effort values remain opaque and a late effort option is awaited", async () => {
  const h = v3Harness()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await h.client.start()
    h.handle((m, p) => {
      if (m.method !== "session/new") return
      const mode = m.params._meta.kiro.modeId
      p.notify("_kiro/tools/didChange", { sessionId: "cold", tags: [] })
      p.reply(m.id, { sessionId: "cold", modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }, v3ConfigOptions()[0]] })
      return true
    })
    const session = await h.client.createSession()
    timer = setTimeout(() => h.processes[0]!.notify("session/update", { sessionId: session.sessionId, update: { sessionUpdate: "config_option_update", configOptions: [
      { id: "effortLevel", currentValue: "Future/Burst!", options: [{ value: "Future/Burst!" }] },
    ] } }), 10)
    expect(await h.client.setEffort(session.sessionId, "Future/Burst!")).toEqual({ success: true, message: "" })
    expect((await h.client.requestEffortOptions(session.sessionId))?.baselineEffort).toBe("Future/Burst!")
    expect(h.processes[0]!.messages.some(m => m.method === "session/set_config_option")).toBe(false)
  } finally { clearTimeout(timer); await h.dispose() }
})

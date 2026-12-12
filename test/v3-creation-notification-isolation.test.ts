import { expect, test } from "bun:test"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

for (const source of ["forgotten", "foreign"]) test(`creation ignores an unrelated ${source} session's notification overflow`, async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const previous = await h.client.createSession()
    await h.client.abandonSession(previous.sessionId)
    h.handle((m, p) => {
      if (m.method !== "session/new") return
      for (let i = 0; i < 200; i++) p.notify("session/update", { sessionId: source === "forgotten" ? previous.sessionId : "foreign", update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
      p.reply(m.id, { sessionId: "fresh", modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions() })
      return true
    })
    const fresh = await h.client.createSession()
    await h.client.prompt({ sessionId: fresh.sessionId, prompt: [], onUpdate() {} })
    expect(h.client.getResidentSession(previous.sessionId)).toBeUndefined()
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt").map(m => m.params.sessionId)).toEqual(["fresh"])
  } finally { await h.dispose() }
})

test("overflow for the session being registered still refuses confirmation", async () => {
  const h = v3Harness()
  h.handle((m, p) => {
    if (m.method !== "session/new") return
    for (let i = 0; i < 200; i++) p.notify("session/update", { sessionId: "overflow", update: { sessionUpdate: "current_mode_update", currentModeId: h.client.getAgentName() } })
    p.reply(m.id, { sessionId: "overflow", modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions() })
    return true
  })
  try {
    await h.client.start()
    await expect(h.client.createSession()).rejects.toBeInstanceOf(Error)
    expect(h.client.getResidentSession("overflow")).toBeUndefined()
  } finally { await h.dispose() }
})

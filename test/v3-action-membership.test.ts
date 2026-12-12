import { expect, spyOn, test } from "bun:test"
import { v3Harness } from "./v3-fixtures"

for (const action of ["model", "effort", "mode", "steer", "clear-steers", "compact", "clear", "command"]) test(`unregistered v3 sessions cannot issue ${action} actions`, async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const send = spyOn(h.client as any, "sendRequest").mockResolvedValue({ success: true, queued: true })
    try {
      const running = action === "model" ? h.client.setModel("unknown", "model")
        : action === "effort" ? h.client.setEffort("unknown", "low")
        : action === "mode" ? h.client.setMode("unknown", h.client.getAgentName()!)
        : action === "steer" ? h.client.steer("unknown", "text")
        : action === "clear-steers" ? h.client.clearSteers("unknown")
        : h.client.executeCommand("unknown", action === "command" ? "native" : action)
      expect(await running.catch(error => error)).toBeInstanceOf(Error)
      expect(send).not.toHaveBeenCalled()
    } finally { send.mockRestore() }
  } finally { await h.dispose() }
})

test("an unknown saved ID can still enter through load", async () => {
  const h = v3Harness()
  h.handle((m, p) => {
    if (m.method === "session/load") { p.reply(m.id, { sessionId: m.params.sessionId, modes: { currentModeId: h.client.getAgentName() }, configOptions: [] }); return true }
    if (m.method === "_session/steer") { p.reply(m.id, { queued: true }); return true }
  })
  try {
    await h.client.start()
    await h.client.loadSession("saved")
    expect(await h.client.steer("saved", "text")).toBe(true)
  } finally { await h.dispose() }
})

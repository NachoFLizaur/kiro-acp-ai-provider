import { afterEach, expect } from "bun:test"
import { virtualTest as test } from "./v3-virtual-time"
import { KiroSessionRestoreError } from "../src/kiro-engine"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose() })

for (const confirmation of ["current_mode_update", "config_option_update", "new-failure"]) test(`a failed public switch cannot be revived by late confirmation: ${confirmation}`, async () => {
  const h = v3Harness()
  cleanup.push(() => h.dispose())
  let repairing = false
  h.handle((m, p) => {
    if (m.method !== "session/set_mode") return
    if (!repairing) { p.reply(m.id, { currentModeId: "vibe" }); return true }
    p.notify("session/update", { sessionId: m.params.sessionId, update: confirmation === "config_option_update"
      ? { sessionUpdate: confirmation, configOptions: [{ id: "mode", currentValue: h.client.getAgentName(), options: [] }, ...v3ConfigOptions()] }
      : { sessionUpdate: "current_mode_update", currentModeId: h.client.getAgentName() } })
    p.reply(m.id, {})
    return true
  })
  await h.client.start()
  const { sessionId } = await h.client.createSession()
  await expect(h.client.setMode(sessionId, h.client.getAgentName()!)).rejects.toBeInstanceOf(KiroSessionRestoreError)
  repairing = true
  h.processes[0]!.notify("session/update", { sessionId, update: confirmation === "config_option_update"
    ? { sessionUpdate: confirmation, configOptions: [{ id: "mode", currentValue: h.client.getAgentName(), options: [] }, ...v3ConfigOptions()] }
    : { sessionUpdate: "current_mode_update", currentModeId: h.client.getAgentName() } })
  expect(await h.client.repairAgentMode(sessionId)).toBe(true)
  expect(h.client.getResidentSession(sessionId)).toBeUndefined()
  expect(h.client.getResidentSession((await h.client.createSession()).sessionId)).toBeDefined()
})

import { afterEach, expect } from "bun:test"
import { virtualTest as test } from "./v3-virtual-time"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

for (const failure of ["error", "timeout"]) test(`failed reload confirmation cannot revive an older resident session: ${failure}`, async () => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  h.handle((m, p) => {
    if (m.method === "session/load") {
      p.reply(m.id, { modes: { currentModeId: "vibe" }, configOptions: v3ConfigOptions() })
      return true
    }
    if (m.method === "session/set_mode") {
      if (failure === "error") p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "Mode unavailable" } }) + "\n")
      else p.reply(m.id, {})
      return true
    }
  })
  await h.client.start()
  const { sessionId } = await h.client.createSession()
  const error = await h.client.loadSession(sessionId).catch(error => error)
  expect(error).toBeInstanceOf(Error)
  expect(h.client.canRecoverSessionLoad(error, sessionId)).toBe(false)
  expect(h.client.getResidentSession(sessionId)).toBeUndefined()
  await expect(h.client.prompt({ sessionId, prompt: [], onUpdate() {} })).rejects.toBeInstanceOf(Error)
})

for (const operation of ["load", "repair", "config"]) test(`retired sessions cannot be recreated by a late ${operation} reply`, async () => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  let reply: (() => void) | undefined
  h.handle((m, p) => {
    if ((operation === "load" && m.method === "session/load") || (operation === "repair" && m.method === "session/set_mode") ||
      (operation === "config" && m.method === "session/set_config_option")) {
      reply = () => p.reply(m.id, { modes: { currentModeId: h.client.getAgentName() }, configOptions: [
        { id: "mode", currentValue: "vibe", options: [] }, ...v3ConfigOptions(),
      ].filter(option => operation === "config" || option.id !== "mode") })
      return true
    }
  })
  await h.client.start()
  const { sessionId } = await h.client.createSession()
  if (operation === "repair") h.processes[0]!.notify("session/update", { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
  const running = (operation === "load" ? h.client.loadSession(sessionId) : operation === "repair" ? h.client.repairAgentMode(sessionId) : h.client.setModel(sessionId, "claude-haiku-4.5")).catch(error => error)
  for (let i = 0; i < 10 && !reply; i++) await Promise.resolve()
  expect(reply).toBeDefined()
  await h.client.abandonSession(sessionId)
  reply!()
  await running
  for (const name of ["sessions", "loadedSessions", "modeErrors", "restoreFailures", "bridgeErrors", "configUpdates", "sessionMcpEntries", "modeRestorations"]) {
    expect(Reflect.get(h.client, name).has(sessionId)).toBe(false)
  }
})

test("a closing session refuses resident reuse and prompting before acknowledgement", async () => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  let confirm!: () => void
  h.handle((m, p) => {
    if (m.method === "initialize") { p.reply(m.id, { agentCapabilities: { sessionCapabilities: { close: {} } } }); return true }
    if (m.method === "session/close") { confirm = () => p.reply(m.id, {}); return true }
  })
  await h.client.start()
  const { sessionId } = await h.client.createSession()
  const closing = h.client.closeSession(sessionId)
  const resident = h.client.getResidentSession(sessionId)
  const prompt = await h.client.prompt({ sessionId, prompt: [], onUpdate() {} }).catch(error => error)
  confirm()
  await closing
  expect(resident).toBeUndefined()
  expect(prompt).toBeInstanceOf(Error)
})

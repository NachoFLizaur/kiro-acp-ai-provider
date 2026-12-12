import { afterEach, expect } from "bun:test"
import { virtualTest as test } from "./v3-virtual-time"
import { KiroModeError } from "../src/kiro-engine"
import { v3Harness } from "./v3-fixtures"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

for (const failure of ["error", "timeout"]) test(`mode repair remains fail-closed after ${failure}`, async () => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  h.handle((m, p) => {
    if (m.method !== "session/set_mode") return
    if (failure === "error") p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "Mode unavailable" } }) + "\n")
    else p.reply(m.id, {})
    return true
  })
  await h.client.start()
  const { sessionId } = await h.client.createSession()
  h.processes[0]!.notify("session/update", { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
  await h.client.repairAgentMode(sessionId).catch(() => false)
  expect(h.client.getResidentSession(sessionId)).toBeUndefined()
  await expect(h.client.prompt({ sessionId, prompt: [], onUpdate() {} })).rejects.toBeInstanceOf(KiroModeError)
  expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toHaveLength(0)
})

test("a parallel prompt cannot pass an unconfirmed mode repair", async () => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  let confirm: (() => void) | undefined
  h.handle((m, p) => {
    if (m.method !== "session/set_mode") return
    confirm = () => p.reply(m.id, { currentModeId: h.client.getAgentName() })
    return true
  })
  await h.client.start()
  const { sessionId } = await h.client.createSession()
  h.processes[0]!.notify("session/update", { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
  const repairing = h.client.repairAgentMode(sessionId)
  expect(confirm).toBeDefined()
  const resident = h.client.getResidentSession(sessionId)
  const parallel = await h.client.prompt({ sessionId, prompt: [], onUpdate() {} }).catch(error => error)
  confirm!()
  expect(await repairing).toBe(true)
  expect(resident).toBeUndefined()
  expect(parallel).toBeInstanceOf(KiroModeError)
  await expect(h.client.prompt({ sessionId, prompt: [], onUpdate() {} })).resolves.toEqual({ stopReason: "end_turn" })
})

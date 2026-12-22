import { expect, test } from "bun:test"
import { V3_FORGOTTEN_SESSION_LIMIT } from "../src/v3-session-registry"
import { rememberSessionMapping, retireSession, sessionMappingKeys } from "../src/v3-turn-recovery"
import { v3Harness } from "./v3-fixtures"

test("a close made while calls are being cancelled waits for the close already under way", async () => {
  const h = v3Harness()
  let confirm = () => {}, nested: Promise<void> | undefined, settled = false
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession(), router = h.client.getIPCServer()!.getLaneRouter()
    const unregister = router.unregister.bind(router)
    router.unregister = (...args: Parameters<typeof unregister>) => {
      nested ??= h.client.closeSession(sessionId).then(() => { settled = true })
      unregister(...args)
    }
    h.handle((m, p) => {
      if (m.method !== "session/close") return
      confirm = () => p.reply(m.id, {}); return true
    })
    const closing = h.client.closeSession(sessionId)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(settled).toBe(false)
    confirm()
    await Promise.all([closing, nested])
    expect(h.processes[0]!.messages.filter(m => m.method === "session/close" && m.params.sessionId === sessionId)).toHaveLength(1)
  } finally { confirm(); await h.dispose() }
})

test("mapping hints of sessions that are no longer remembered at all are pruned too", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const live = await h.client.createSession()
    rememberSessionMapping(h.client, live.sessionId, "live")
    for (let i = 0; i < V3_FORGOTTEN_SESSION_LIMIT; i++) rememberSessionMapping(h.client, `gone-${i}`, `chat-${i}`)
    await retireSession(h.client, "last")
    expect(sessionMappingKeys(h.client, "gone-0")).toEqual([])
    expect(sessionMappingKeys(h.client, live.sessionId)).toEqual(["live"])
  } finally { await h.dispose() }
})

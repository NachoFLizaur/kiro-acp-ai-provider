import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { failureFixture } from "./v3-failure-fixtures"

test("an authenticated cancellation marker arriving before admission suppresses the late request", async () => {
  const h = failureFixture({ engine: "v3" })
  try {
    await h.client.start()
    const server = h.client.getIPCServer()!, path = h.client.createSessionToolsFilePath("preadmission")
    const session = await h.client.createSessionWithToolsPath(path)
    const post = (route: string, body: unknown, secret = server.getSecret()) => fetch(`http://127.0.0.1:${server.getPort()}${route}`, { method: "POST", headers: { Authorization: `Bearer ${secret}` }, body: JSON.stringify(body) })
    expect((await post("/tool/cancel", { callId: "early", reason: "mcp-cancelled" }, "wrong")).status).toBe(401)
    expect(server.hasRetiredCall("early")).toBe(false)
    expect((await post("/tool/cancel", { callId: "early", reason: "mcp-cancelled" })).status).toBe(200)
    const late = await post("/tool/pending", { callId: "early", toolName: "echo", args: {}, laneId: path, laneGeneration: "turn" })
    expect(await late.json()).toMatchObject({ status: "error", code: "TOOL_CANCELLED" })
    expect(server.hasPendingCall("early")).toBe(false)
    expect(h.client.getResidentSession(session.sessionId)?.sessionId).toBe(session.sessionId)
  } finally { await h.dispose() }
})

test("an old-generation disconnect cannot poison a newer turn on the same bridge path", async () => {
  const h = failureFixture({ engine: "v3" })
  try {
    await h.client.start()
    const server = h.client.getIPCServer()!, path = h.client.createSessionToolsFilePath("stale-close")
    writeFileSync(path, JSON.stringify({ laneGeneration: "old" }))
    const session = await h.client.createSessionWithToolsPath(path)
    let admitted!: () => void
    const admission = new Promise<void>(resolve => { admitted = resolve })
    server.getLaneRouter().register(session.sessionId, () => admitted(), path, "old")
    const abort = new AbortController()
    const request = fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, { method: "POST", signal: abort.signal, headers: { Authorization: `Bearer ${server.getSecret()}` }, body: JSON.stringify({ callId: "old-call", toolName: "echo", args: {}, laneId: path, laneGeneration: "old" }) }).catch(() => undefined)
    await admission
    writeFileSync(path, JSON.stringify({ laneGeneration: "new" }))
    abort.abort(); await request
    for (let i = 0; i < 500 && !server.hasRetiredCall("old-call"); i++) await Bun.sleep(2)
    expect(server.hasRetiredCall("old-call")).toBe(true)
    await expect(h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })).resolves.toEqual({ stopReason: "end_turn" })
    expect(h.client.getResidentSession(session.sessionId)?.sessionId).toBe(session.sessionId)
  } finally { await h.dispose() }
})

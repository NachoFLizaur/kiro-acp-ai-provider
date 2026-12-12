import { expect, spyOn, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

for (const stage of ["load", "confirmation"]) test(`tool calls arriving during ${stage} are retired, not buffered for later delivery`, async () => {
  const h = v3Harness()
  let release = () => {}, entered = () => {}, routed = () => {}
  const entering = new Promise<void>(done => { entered = done })
  const routing = new Promise<void>(done => { routed = done })
  let loading: ReturnType<typeof h.client.loadSession> | undefined
  let request: Promise<Response> | undefined
  let route: ReturnType<typeof spyOn> | undefined
  h.handle((m, p) => {
    if (m.method === "session/load") {
      if (stage === "load") { release = () => p.reply(m.id, { modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions() }); entered() }
      else p.reply(m.id, { modes: { currentModeId: "vibe" }, configOptions: v3ConfigOptions() })
      return true
    }
    if (m.method === "session/set_mode") { release = () => p.reply(m.id, { currentModeId: h.client.getAgentName() }); entered(); return true }
  })
  try {
    await h.client.start()
    const path = h.client.createSessionToolsFilePath("early")
    writeFileSync(path, "{}")
    const ipc = h.client.getIPCServer()!, router = ipc.getLaneRouter()
    const original = router.route.bind(router)
    route = spyOn(router, "route").mockImplementation(call => { original(call); routed() })
    loading = h.client.loadSession("saved", path)
    await entering
    request = fetch(`http://127.0.0.1:${ipc.getPort()}/tool/pending`, { method: "POST", headers: { authorization: `Bearer ${ipc.getSecret()}` },
      body: JSON.stringify({ callId: "early", toolName: "echo", args: {}, laneId: path, laneGeneration: "turn" }) })
    await Promise.race([request.then(() => {}), routing])
    release()
    await loading
    let deliveries = 0
    router.register("saved", call => { deliveries++; ipc.resolveToolResult({ callId: call.callId, result: "must not drain" }) }, path, "turn")
    expect(await (await request).json()).toMatchObject({ status: "error", code: "TOOL_CANCELLED" })
    expect(deliveries).toBe(0)
    expect(ipc.hasRetiredCall("early")).toBe(true)
    expect(ipc.getPendingCount()).toBe(0)
  } finally { release(); await loading?.catch(() => {}); route?.mockRestore(); await h.dispose(); await request?.catch(() => {}) }
})

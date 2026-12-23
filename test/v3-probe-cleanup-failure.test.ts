import { afterEach, expect, spyOn, test } from "bun:test"
import { ACPClient, KiroACPConnectionError } from "../src/acp-client"
import { resetEngineCompatibility } from "../src/engine-selection"
import { engineDefaults, engineFor } from "../src/kiro-engine"
import { deadline } from "./v3-call-fixture"
import { v3Harness } from "./v3-fixtures"

afterEach(() => { engineDefaults.value = "v2"; resetEngineCompatibility() })

const refuseProbe = (h: ReturnType<typeof v3Harness>, close: (m: any, p: any) => void) => h.handle((m, p) => {
  if (!p.argv.includes("v3")) return
  if (m.method === "session/close") { close(m, p); return true }
  if (m.method !== "session/new") return
  p.reply(m.id, { sessionId: "probe", modes: { currentModeId: "vibe" }, configOptions: [{ id: "mode", currentValue: "vibe" }] })
  return true
})

test("a proven v3 incompatibility still falls back when closing the probe fails", async () => {
  engineDefaults.value = "v3"
  const h = v3Harness({ engine: undefined })
  const warning = spyOn(console, "warn").mockImplementation(() => {})
  refuseProbe(h, (m, p) => p.error(m.id, -32000, "close failed"))
  try {
    await deadline(h.client.start())
    expect(engineFor(h.client).id).toBe("v2")
    expect(h.client.getEngineStatus().fallbackReason).toBe("inline agent ignored: vibe mode")
    expect(warning).toHaveBeenCalledTimes(1)
  } finally { warning.mockRestore(); await h.dispose() }
})

test("an explicit v3 client names the proven incompatibility when closing the probe fails", async () => {
  const h = v3Harness()
  refuseProbe(h, (_m, p) => p.exit(1))
  try {
    await expect(h.client.start()).rejects.toThrow("Kiro v3 unavailable: inline agent ignored: vibe mode")
  } finally { await h.dispose() }
})

const shortClose = (client: object) => {
  const request = Reflect.get(client, "sendRequest").bind(client)
  return spyOn(client as any, "sendRequest").mockImplementation((method: string, params: unknown, timeout?: number) =>
    request(method, params, method === "session/close" ? 3 : timeout))
}

for (const explicit of [false, true]) test(`a passed check starts v3 although closing the probe times out, explicit=${explicit}`, async () => {
  engineDefaults.value = "v3"
  const h = v3Harness({ engine: explicit ? "v3" : undefined }), short = shortClose(h.client)
  const warning = spyOn(console, "warn").mockImplementation(() => {})
  let late = () => {}
  h.handle((m, p) => {
    if (m.method !== "session/close") return
    late = () => p.reply(m.id, {})
    return true
  })
  try {
    await deadline(h.client.start())
    expect(h.client.getEngineStatus()).toMatchObject({ engine: "v3" })
    expect(warning).not.toHaveBeenCalled()
    late()
    const { sessionId } = await deadline(h.client.createSession())
    const { stopReason } = await deadline(h.client.prompt({ sessionId, prompt: [{ type: "text", text: "Hello" }], onUpdate() {} }))
    expect(stopReason).toBe("end_turn")
    expect(h.processes).toHaveLength(1)
  } finally { short.mockRestore(); warning.mockRestore(); await h.dispose() }
})

test("a proven v3 incompatibility still falls back when closing the probe times out", async () => {
  engineDefaults.value = "v3"
  const h = v3Harness({ engine: undefined }), short = shortClose(h.client)
  const warning = spyOn(console, "warn").mockImplementation(() => {})
  refuseProbe(h, () => {})
  try {
    await deadline(h.client.start())
    expect(h.client.getEngineStatus()).toMatchObject({ engine: "v2", fallbackReason: "inline agent ignored: vibe mode" })
  } finally { short.mockRestore(); warning.mockRestore(); await h.dispose() }
})

test("a kiro-cli that dies while the probe closes still fails the start", async () => {
  const h = v3Harness()
  h.handle((m, p) => { if (m.method === "session/close") { p.exit(1); return true } })
  try {
    await expect(deadline(h.client.start())).rejects.toBeInstanceOf(KiroACPConnectionError)
    expect(h.client.isRunning()).toBe(false)
  } finally { await h.dispose() }
})

test("another error while closing the probe still fails the start", async () => {
  engineDefaults.value = "v3"
  const h = v3Harness({ engine: undefined })
  h.handle((m, p) => { if (m.method === "session/close") { p.error(m.id, -32000, "Request timed out after 5000ms: session/close"); return true } })
  try {
    await expect(deadline(h.client.start())).rejects.toMatchObject({ code: -32000 })
    expect(h.client.getEngineStatus().fallbackReason).toBeUndefined()
    expect(h.processes).toHaveLength(1)
  } finally { await h.dispose() }
})

test("a lost connection still fails the start when closing the probe times out", async () => {
  const h = v3Harness(), short = shortClose(h.client)
  h.handle((m, p) => { if (m.method === "session/close") { Object.defineProperty(p.stdin, "writable", { value: false }); return true } })
  try {
    await expect(deadline(h.client.start())).rejects.toThrow("Request timed out after 3ms: session/close")
  } finally { short.mockRestore(); await h.dispose() }
})

test("a client stopped while its probe closes leaves the check to the client that waits for it", async () => {
  engineDefaults.value = "v3"
  const h = v3Harness({ engine: undefined }), other = new ACPClient(h.client.getOptions()), short = shortClose(h.client)
  let waiting: Promise<unknown> | undefined
  h.handle((m, p) => {
    if (m.method !== "session/close" || p !== h.processes[0]) return
    waiting = other.start()
    Reflect.get(h.client, "lifetime").abort()
    return true
  })
  try {
    await expect(deadline(h.client.start())).rejects.toThrow()
    await deadline(waiting!)
    const probes = h.processes.at(-1)!.messages.filter(m => m.method === "session/new")
    expect(probes).toHaveLength(1)
    expect(other.getEngineStatus()).toMatchObject({ engine: "v3" })
  } finally { short.mockRestore(); await other.stop(); await h.dispose() }
})

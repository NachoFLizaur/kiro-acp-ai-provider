import { afterEach, expect, spyOn, test } from "bun:test"
import { ACPClient } from "../src/acp-client"
import { createKiroAcp } from "../src/kiro-acp-provider"
import { listModels } from "../src/kiro-models"
import { engineDefaults } from "../src/kiro-engine"
import { resetEngineCompatibility } from "../src/engine-selection"
import { productionDefault } from "./setup/engine-default"
import { v3Harness, v3Initialize } from "./v3-fixtures"

const initial = engineDefaults.value
afterEach(() => { engineDefaults.value = initial; resetEngineCompatibility() })

test("the production default is v3, independently of the ordinary test pin", () => {
  expect(productionDefault).toBe("v3")
})

test("default M startup reports a detached status and stays on v3 across restart failure", async () => {
  engineDefaults.value = productionDefault
  const h = v3Harness({ engine: undefined }), warning = spyOn(console, "warn").mockImplementation(() => {})
  let clone: ACPClient | undefined
  try {
    expect(h.client.getEngineStatus()).toEqual({ engine: "v3", selection: "default", ready: false })
    await h.client.start()
    expect(h.client.getEngineStatus()).toEqual({ engine: "v3", selection: "default", ready: true })
    const snapshot = h.client.getEngineStatus() as any
    snapshot.engine = "v2"
    expect(h.client.getEngineStatus().engine).toBe("v3")
    const session = await h.client.createSession()
    await h.client.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "hello" }], onUpdate() {} })
    await h.client.stop()
    h.handle((m, p) => { if (m.method !== "initialize") return; p.reply(m.id, null); return true })
    await expect(h.client.start()).rejects.toThrow("malformed initialize reply")
    expect(h.client.getEngineStatus()).toEqual({ engine: "v3", selection: "default", ready: false })
    clone = h.client.clone()
    expect(clone.getEngineStatus()).toEqual({ engine: "v3", selection: "default", ready: false })
    expect(h.processes.every(p => p.argv.includes("v3"))).toBe(true)
    expect(warning).not.toHaveBeenCalled()
  } finally { await clone?.stop(); warning.mockRestore(); await h.dispose() }
})

test("default fallback is reported once and its provenance survives stop/restart and clone", async () => {
  engineDefaults.value = productionDefault
  const h = v3Harness({ engine: undefined }), warning = spyOn(console, "warn").mockImplementation(() => {})
  let clone: ACPClient | undefined
  h.handle((m, p) => { if (m.method !== "initialize" || !p.argv.includes("v3")) return; p.reply(m.id, { protocolVersion: 1, agentCapabilities: {} }); return true })
  try {
    await h.client.start()
    const status = h.client.getEngineStatus()
    expect(status).toMatchObject({ engine: "v2", selection: "default", ready: true })
    expect(status.fallbackReason).toContain("loadSession missing")
    await h.client.stop()
    expect(h.client.getEngineStatus()).toEqual({ ...status, ready: false })
    await h.client.start()
    clone = h.client.clone()
    expect(clone.getEngineStatus()).toEqual({ ...status, ready: false })
    await clone.start()
    expect(clone.getEngineStatus()).toEqual(status)
    expect(warning).toHaveBeenCalledTimes(1)
    expect(h.processes.filter(p => p.argv.includes("v3"))).toHaveLength(1)
  } finally { await clone?.stop(); warning.mockRestore(); await h.dispose() }
})

test("forced v2 and forced v3 retain explicit selection and do not silently change engine", async () => {
  engineDefaults.value = productionDefault
  const h = v3Harness({ engine: "v2" }), forced = new ACPClient({ cwd: h.cwd, engine: "v3", agent: "code" })
  const warning = spyOn(console, "warn").mockImplementation(() => {})
  h.handle((m, p) => { if (m.method !== "initialize" || !p.argv.includes("v3")) return; p.reply(m.id, null); return true })
  try {
    await h.client.start()
    expect(h.client.getEngineStatus()).toEqual({ engine: "v2", selection: "explicit", ready: true })
    await expect(forced.start()).rejects.toThrow("malformed initialize reply")
    expect(forced.getEngineStatus()).toEqual({ engine: "v3", selection: "explicit", ready: false })
    expect(warning).not.toHaveBeenCalled()
  } finally { await forced.stop(); warning.mockRestore(); await h.dispose() }
})

test("provider and model discovery with no engine option start the real v3 default", async () => {
  engineDefaults.value = productionDefault
  const h = v3Harness({ engine: undefined }), provider = createKiroAcp({ cwd: h.cwd, agent: "code" })
  try {
    await provider.getClient().start()
    expect(provider.getClient().getEngineStatus()).toEqual({ engine: "v3", selection: "default", ready: true })
    expect((await listModels({ cwd: h.cwd })).length).toBeGreaterThan(0)
    expect(h.processes.every(p => p.argv.includes("v3"))).toBe(true)
    expect(h.processes.flatMap(p => p.messages).some(m => m.method === "session/prompt")).toBe(false)
  } finally { await provider.shutdown(); await h.dispose() }
})

test("status is not ready while a committed client's new initialize is still pending", async () => {
  engineDefaults.value = productionDefault
  const h = v3Harness({ engine: undefined })
  let pending: any, announce!: () => void
  const entered = new Promise<void>(resolve => { announce = resolve })
  try {
    await h.client.start(); await h.client.stop()
    h.handle((m, p) => { if (m.method !== "initialize") return; pending = { m, p }; announce(); return true })
    const restarting = h.client.start()
    await entered
    expect(h.client.getEngineStatus().ready).toBe(false)
    pending.p.reply(pending.m.id, v3Initialize)
    await restarting
    expect(h.client.getEngineStatus().ready).toBe(true)
  } finally { await h.dispose() }
})

test("a test-only environment value cannot change a client's production selection", async () => {
  engineDefaults.value = productionDefault
  const client = new ACPClient({ cwd: process.cwd(), env: { KIRO_ACP_TEST_ENGINE_DEFAULT: "v2" } })
  try { expect(client.getEngineStatus().engine).toBe("v3") }
  finally { await client.stop() }
})

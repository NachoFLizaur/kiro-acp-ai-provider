import { afterEach, expect, spyOn, test } from "bun:test"
import { ACPClient } from "../src/acp-client"
import { engineDefaults, engineFor } from "../src/kiro-engine"
import { kiroCliIdentity, resetEngineCompatibility } from "../src/engine-selection"
import { v3Harness, v3Initialize } from "./v3-fixtures"

afterEach(() => { engineDefaults.value = "v2"; resetEngineCompatibility() })

for (const [text, cause] of [
  ["error: unexpected argument '--agent-engine' found\n", "engine flag rejected"],
  ["error: invalid value 'v3' for '--agent-engine <ENGINE>'\n", "v3 value rejected"],
  ["error: unexpected argument '--workspace-trust' found\n", "workspace trust rejected"],
] as const) for (const explicit of [false, true]) test(`evidenced ${cause}, explicit=${explicit}`, async () => {
  engineDefaults.value = "v3"
  const h = v3Harness({ engine: explicit ? "v3" : undefined }), warning = spyOn(console, "warn").mockImplementation(() => {})
  const other = new ACPClient(h.client.getOptions())
  h.handle((m, p) => {
    if (m.method === "initialize" && p.argv.includes("v3")) { p.stderr.write(text); p.exit(2); return true }
  })
  try {
    if (explicit) {
      await expect(h.client.start()).rejects.toThrow(cause)
      await expect(other.start()).rejects.toThrow(cause)
      expect(warning).not.toHaveBeenCalled()
    } else {
      await h.client.start(); await other.start()
      expect(engineFor(h.client).id).toBe("v2")
      expect(warning).toHaveBeenCalledTimes(1)
      expect(warning.mock.calls[0]![0]).toContain(cause)
    }
    expect(h.processes.filter(p => p.argv.includes("v3"))).toHaveLength(1)
    expect(h.processes.flatMap(p => p.messages).some(m => m.method === "session/prompt")).toBe(false)
  } finally { await other.stop(); warning.mockRestore(); await h.dispose() }
})

for (const [missing, cause] of [
  ["loadSession", "loadSession missing"],
  ["strictSessionLoad", "strictSessionLoad missing"],
  ["close", "session close missing"]
] as const)
  test(`initialize has a distinct cause for ${missing}`, async () => {
    const h = v3Harness()
    h.handle((m, p) => {
      if (m.method !== "initialize") return
      const result = structuredClone(v3Initialize) as any
      if (missing === "loadSession") delete result.agentCapabilities.loadSession
      if (missing === "strictSessionLoad") delete result.agentCapabilities._meta.kiro.strictSessionLoad
      if (missing === "close") delete result.agentCapabilities.sessionCapabilities.close
      p.reply(m.id, result); return true
    })
    try { await expect(h.client.start()).rejects.toThrow(cause); expect(h.processes[0]!.messages.some(m => m.method === "session/prompt")).toBe(false) }
    finally { await h.dispose() }
  })

for (const failure of ["vibe", "foreign", "config", "not found", "malformed", "tools"]) test(`a toolless probe names ${failure} evidence without prompting`, async () => {
  const h = v3Harness()
  h.handle((m, p) => {
    if (m.method !== "session/new") return
    const mode = m.params._meta.kiro.modeId
    expect(m.params._meta.kiro.customAgents[0].prompt.trim()).not.toBe("")
    if (failure === "not found") p.notify("_kiro/customAgent/not_found", { sessionId: "probe" })
    p.notify("_kiro/tools/didChange", { sessionId: "probe", tags: failure === "tools" ? [{ tag: "fs_read", source: "builtin" }] : [] })
    p.reply(
      m.id,
      failure === "malformed"
        ? { sessionId: "probe" }
        : {
          sessionId: "probe",
          modes: { currentModeId: failure === "vibe" ? "vibe" : failure === "foreign" ? "other" : mode },
          configOptions: [{ id: "mode", currentValue: failure === "config" ? "vibe" : mode }]
        }
    )
    return true
  })
  const cause = {
    vibe: "vibe mode",
    foreign: "foreign mode",
    config: "config mode mismatch",
    "not found": "custom agent not found",
    malformed: "malformed probe reply",
    tools: "unexpected probe tools"
  }[failure]!
  try {
    await expect(h.client.start()).rejects.toThrow(cause)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/close").map(m => m.params.sessionId)).toEqual(["probe"])
    expect(h.processes[0]!.messages.some(m => m.method === "session/prompt")).toBe(false)
  } finally { await h.dispose() }
})

test("a CLI without v2 supports explicit v3 but explicit v2 never gets a flagless retry", async () => {
  const h = v3Harness(), legacy = new ACPClient({ cwd: h.cwd, engine: "v2" })
  h.handle((m, p) => {
    if (m.method === "initialize" && p.argv.includes("v2")) { p.stderr.write("error: invalid value 'v2' for '--agent-engine <ENGINE>'\n"); p.exit(2); return true }
  })
  try {
    await h.client.start()
    expect(engineFor(h.client).id).toBe("v3")
    await expect(legacy.start()).rejects.toThrow("v2 engine value rejected")
    expect(h.processes.every(p => p.argv.includes("--agent-engine"))).toBe(true)
    expect(h.processes.filter(p => p.argv.includes("v2"))).toHaveLength(1)
    expect(h.processes.flatMap(p => p.messages).some(m => m.method === "session/prompt")).toBe(false)
  } finally { await legacy.stop(); await h.dispose() }
})

test("when neither engine is supported one error names both causes and no fallback-success warning is printed", async () => {
  engineDefaults.value = "v3"
  const h = v3Harness({ engine: undefined }), warning = spyOn(console, "warn").mockImplementation(() => {})
  h.handle((m, p) => {
    if (m.method !== "initialize") return
    if (p.argv.includes("v3")) p.reply(m.id, { protocolVersion: 1, agentCapabilities: {} })
    else { p.stderr.write("error: invalid value 'v2' for '--agent-engine <ENGINE>'\n"); p.exit(2) }
    return true
  })
  try {
    const error = await h.client.start().catch(e => e)
    expect(error.message).toContain("loadSession missing")
    expect(error.message).toContain("v2 engine value rejected")
    expect(error.data.reason).toBe("engines-unavailable")
    expect(h.processes.map(p => p.argv.slice(0, 3))).toEqual([["acp", "--agent-engine", "v3"], ["acp", "--agent-engine", "v2"]])
    expect(h.client.isRunning()).toBe(false)
    expect(engineFor(h.client).id).toBe("v3")
    expect(warning).not.toHaveBeenCalled()
  } finally { warning.mockRestore(); await h.dispose() }
})

test("a warm positive cache does not turn a post-initialize crash into a successful start", async () => {
  const h = v3Harness()
  try {
    await h.client.start(); await h.client.stop()
    h.handle((m, p) => { if (m.method !== "initialize") return; p.reply(m.id, v3Initialize); p.exit(1); return true })
    await expect(h.client.start()).rejects.toThrow("Process exited during initialize")
    h.handle(() => false)
    await h.client.start()
    expect(engineFor(h.client).id).toBe("v3")
  } finally { await h.dispose() }
})

for (const [method, code, cause] of [
  ["initialize", -32601, "initialize missing"], ["initialize", -32602, "initialize parameters rejected"],
  ["session/new", -32601, "session/new missing"], ["session/new", -32602, "inline agent parameters rejected"],
  ["session/close", -32601, "probe cleanup failed"],
] as const) test(`explicit protocol rejection identifies ${cause}`, async () => {
  const h = v3Harness()
  h.handle((m, p) => { if (m.method !== method) return; p.error(m.id, code, "Unsupported operation or parameters"); return true })
  try {
    await expect(h.client.start()).rejects.toThrow(cause)
    expect(h.processes[0]!.messages.some(m => m.method === "session/prompt")).toBe(false)
  } finally { await h.dispose() }
})

test("a missing inline prompt is detected even when the CLI silently chooses vibe", async () => {
  const h = v3Harness()
  const engine = engineFor(h.client), original = engine.newSessionParams.bind(engine)
  const params = spyOn(engine, "newSessionParams").mockImplementation((options, servers) => {
    const result = original(options, servers) as any
    delete result._meta.kiro.customAgents[0].prompt
    return result
  })
  h.handle((m, p) => {
    if (m.method !== "session/new" || m.params._meta.kiro.customAgents[0].prompt) return
    p.notify("_kiro/tools/didChange", { sessionId: "probe", tags: [] })
    p.reply(m.id, { sessionId: "probe", modes: { currentModeId: "vibe" }, configOptions: [{ id: "mode", currentValue: "vibe" }] })
    return true
  })
  try { await expect(h.client.start()).rejects.toThrow("vibe mode"); expect(h.processes[0]!.messages.some(m => m.method === "session/prompt")).toBe(false) }
  finally { params.mockRestore(); await h.dispose() }
})

test("a transient v2 failure after an evidenced v3 refusal is not relabeled as incompatibility", async () => {
  engineDefaults.value = "v3"
  const h = v3Harness({ engine: undefined }), warning = spyOn(console, "warn").mockImplementation(() => {})
  const marker = new Error("spawn EACCES")
  h.handle((m, p) => {
    if (m.method !== "initialize") return
    if (p.argv.includes("v3")) p.reply(m.id, null)
    else p.emit("error", marker)
    return true
  })
  try {
    const error = await h.client.start().catch(e => e)
    expect(error.message).toContain("spawn EACCES")
    expect(error.data?.reason).not.toBe("engines-unavailable")
    expect(warning).not.toHaveBeenCalled()
    expect(engineFor(h.client).id).toBe("v3")
    expect(h.processes.every(p => p.argv.includes("--agent-engine"))).toBe(true)
  } finally { warning.mockRestore(); await h.dispose() }
})

for (const failure of ["entry overflow", "byte overflow", "timeout with rejected cleanup"]) test(`probe resource/transient failure is not a cached incompatibility: ${failure}`, async () => {
  engineDefaults.value = "v3"
  const h = v3Harness({ engine: undefined }), warning = spyOn(console, "warn").mockImplementation(() => {})
  const originalTimer = globalThis.setTimeout
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(((fn: any, delay?: number, ...args: any[]) => originalTimer(fn, delay === 5000 ? 3 : delay, ...args)) as typeof setTimeout)
  h.handle((m, p) => {
    if (m.method === "session/new") {
      if (failure === "entry overflow") for (let i = 0; i < 65; i++) p.notify("_kiro/tools/didChange", { sessionId: `other-${i}`, tags: [] })
      if (failure === "byte overflow") p.notify("_kiro/tools/didChange", { sessionId: "x".repeat(65537), tags: [] })
      const mode = m.params._meta.kiro.modeId
      p.reply(m.id, { sessionId: "probe", modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }] })
      return true
    }
    if (failure === "timeout with rejected cleanup" && m.method === "session/close") { p.error(m.id, -32601, "Method not found"); return true }
  })
  try {
    const error = await h.client.start().catch(e => e)
    expect(error).toBeInstanceOf(Error)
    expect(error.message).toContain(failure.includes("overflow") ? "notification limit" : "timed out")
    expect(error.data?.reason).not.toBe("v3-unsupported")
    expect(warning).not.toHaveBeenCalled()
    h.handle(() => false)
    await h.client.start()
    expect(engineFor(h.client).id).toBe("v3")
    expect(h.processes.every(p => p.argv.includes("v3"))).toBe(true)
  } finally { timer.mockRestore(); warning.mockRestore(); await h.dispose() }
})

test("relative PATH components cannot cache a workspace identity for a private process cwd", async () => {
  const h = v3Harness()
  try {
    for (const PATH of ["", ".", "bin", "/usr/bin:."]) expect(kiroCliIdentity({ cwd: h.cwd, env: { PATH } })).toBeUndefined()
    expect(h.spawn).not.toHaveBeenCalled()
  } finally { await h.dispose() }
})

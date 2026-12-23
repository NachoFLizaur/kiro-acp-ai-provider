import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { ACPClient } from "../src/acp-client"
import { createKiroAcp } from "../src/kiro-acp-provider"
import { listModels } from "../src/kiro-models"
import { checkEngineCompatibility, kiroCliIdentity, resetEngineCompatibility } from "../src/engine-selection"
import { engineDefaults, engineFor, KiroV3CompatibilityError } from "../src/kiro-engine"
import { v3Harness, v3Initialize } from "./v3-fixtures"

afterEach(() => { engineDefaults.value = "v2"; resetEngineCompatibility() })

test("startup compatibility is cached across restarts without another probe", async () => {
  const h = v3Harness()
  const other = new ACPClient(h.client.getOptions())
  try {
    await h.client.start()
    await other.start()
    await h.client.stop()
    await h.client.start()
    const messages = h.processes.flatMap(proc => proc.messages)
    expect(messages.filter(m => m.method === "session/new")).toHaveLength(1)
    expect(messages.filter(m => m.method === "session/close")).toHaveLength(1)
    expect(messages.filter(m => m.method === "session/prompt")).toEqual([])
  } finally { await other.stop(); await h.dispose() }
})

test("the default-selected engine falls back once across clients and restarts", async () => {
  engineDefaults.value = "v3"
  const h = v3Harness({ engine: undefined })
  const warning = spyOn(console, "warn").mockImplementation(() => {})
  const other = new ACPClient(h.client.getOptions())
  let clone: ACPClient | undefined
  h.handle((m, p) => {
    if (m.method === "initialize" && p.argv.includes("v3")) {
      p.reply(m.id, { protocolVersion: 1, agentCapabilities: {} })
      return true
    }
  })
  try {
    await h.client.start()
    expect(engineFor(h.client).id).toBe("v2")
    await h.client.createSession()
    await h.client.stop()
    await h.client.start()
    await other.start()
    clone = h.client.clone()
    expect(engineFor(clone).id).toBe("v2")
    await clone.start()
    expect(warning).toHaveBeenCalledTimes(1)
    expect(warning.mock.calls[0]?.[0]).toBe("Kiro v3 unavailable: unsupported session operation: loadSession missing; using v2 instead.")
    expect(h.processes.filter(p => p.argv.includes("v3"))).toHaveLength(1)
    expect(h.processes.flatMap(p => p.messages).filter(m => m.method === "session/prompt")).toEqual([])
  } finally { await clone?.stop(); await other.stop(); warning.mockRestore(); await h.dispose() }
})

test("an explicit v3 selection is refused with the cached cause instead of falling back", async () => {
  const h = v3Harness()
  const warning = spyOn(console, "warn").mockImplementation(() => {})
  const other = new ACPClient(h.client.getOptions())
  h.handle((m, p) => {
    if (m.method === "initialize") { p.reply(m.id, null); return true }
  })
  try {
    await expect(h.client.start()).rejects.toThrow("malformed initialize reply")
    await expect(other.start()).rejects.toThrow("malformed initialize reply")
    expect(h.spawn).toHaveBeenCalledTimes(1)
    expect(warning).not.toHaveBeenCalled()
    expect(engineFor(h.client).id).toBe("v3")
    expect(other.isRunning()).toBe(false)
  } finally { await other.stop(); warning.mockRestore(); await h.dispose() }
})

test("a running default-selected v3 conversation never downgrades on restart", async () => {
  engineDefaults.value = "v3"
  const h = v3Harness({ engine: undefined })
  const warning = spyOn(console, "warn").mockImplementation(() => {})
  try {
    await h.client.start()
    const session = await h.client.createSession()
    await h.client.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "Hello" }], onUpdate() {} })
    await h.client.stop()
    h.handle((m, p) => {
      if (m.method === "initialize") { p.reply(m.id, null); return true }
    })
    await expect(h.client.start()).rejects.toThrow("malformed initialize reply")
    expect(engineFor(h.client).id).toBe("v3")
    expect(h.processes.every(p => p.argv.includes("v3"))).toBe(true)
    expect(warning).not.toHaveBeenCalled()
    expect(h.processes[1]!.messages.filter(m => m.method === "session/prompt")).toEqual([])
    expect(engineFor(h.client.clone()).id).toBe("v3")
  } finally { warning.mockRestore(); await h.dispose() }
})

test("the pinned v2 test default does not probe or warn", async () => {
  const h = v3Harness({ engine: undefined })
  const warning = spyOn(console, "warn").mockImplementation(() => {})
  try {
    await h.client.start()
    expect(engineFor(h.client).id).toBe("v2")
    expect(h.processes[0]!.messages.filter(m => m.method === "session/new")).toEqual([])
    expect(warning).not.toHaveBeenCalled()
  } finally { warning.mockRestore(); await h.dispose() }
})

test("compatibility results are isolated by binary identity and concurrent callers share the check", async () => {
  resetEngineCompatibility()
  const check = mock(async () => {})
  await Promise.all([checkEngineCompatibility("binary-a", check), checkEngineCompatibility("binary-a", check)])
  expect(check).toHaveBeenCalledTimes(1)
  await checkEngineCompatibility("binary-b", check)
  expect(check).toHaveBeenCalledTimes(2)
  await checkEngineCompatibility("binary-a", check)
  expect(check).toHaveBeenCalledTimes(2)
  await checkEngineCompatibility(undefined, check)
  await checkEngineCompatibility(undefined, check)
  expect(check).toHaveBeenCalledTimes(4)
})

test("only a classified incompatibility is cached as a refusal", async () => {
  resetEngineCompatibility()
  const check = mock(async () => { throw new KiroV3CompatibilityError("inline agent ignored") })
  await expect(checkEngineCompatibility("unsupported", check)).rejects.toThrow("inline agent ignored")
  await expect(checkEngineCompatibility("unsupported", check)).rejects.toThrow("inline agent ignored")
  expect(check).toHaveBeenCalledTimes(1)
  const transient = mock(async () => { throw new Error("temporary") })
  await expect(checkEngineCompatibility("transient", transient)).rejects.toThrow("temporary")
  await expect(checkEngineCompatibility("transient", transient)).rejects.toThrow("temporary")
  expect(transient).toHaveBeenCalledTimes(2)
})

test("executable identity follows the effective path and changes when binary metadata changes", async () => {
  const h = v3Harness()
  try {
    const bin = join(h.cwd, "bin")
    const alias = join(h.cwd, "alias")
    mkdirSync(bin)
    const binary = join(bin, "kiro-cli")
    writeFileSync(binary, "#!/bin/sh\nexit 1\n")
    chmodSync(binary, 0o755)
    symlinkSync(bin, alias, "dir")
    const options = { cwd: h.cwd, env: { PATH: bin } }
    const before = kiroCliIdentity(options)
    expect(before).toBeDefined()
    expect(kiroCliIdentity({ cwd: h.cwd, env: { PATH: alias } })).toBe(before)
    utimesSync(binary, new Date(), new Date(Date.now() + 2000))
    expect(kiroCliIdentity(options)).not.toBe(before)
    expect(kiroCliIdentity({ cwd: h.cwd, env: { PATH: join(h.cwd, "missing") } })).toBeUndefined()
    expect(h.spawn).not.toHaveBeenCalled()
  } finally { await h.dispose() }
})

test("provider startup and model discovery share default fallback without extra warnings", async () => {
  engineDefaults.value = "v3"
  const h = v3Harness()
  const warning = spyOn(console, "warn").mockImplementation(() => {})
  const provider = createKiroAcp({ cwd: h.cwd })
  h.handle((m, p) => {
    if (m.method === "initialize" && p.argv.includes("v3")) { p.reply(m.id, null); return true }
  })
  try {
    await provider.getClient().start()
    expect(engineFor(provider.getClient()).id).toBe("v2")
    expect(await listModels({ cwd: h.cwd })).toEqual([])
    expect(warning).toHaveBeenCalledTimes(1)
    expect(h.processes.filter(p => p.argv.includes("v3"))).toHaveLength(1)
    expect(h.processes.flatMap(p => p.messages).filter(m => m.method === "session/prompt")).toEqual([])
  } finally { await provider.shutdown(); warning.mockRestore(); await h.dispose() }
})

test("session operations cannot race ahead of the prompt-free startup check", async () => {
  const h = v3Harness()
  let observed!: () => void
  const initializeSeen = new Promise<void>(resolve => { observed = resolve })
  let initializeId = 0
  h.handle((m) => {
    if (m.method === "initialize") { initializeId = m.id; observed(); return true }
  })
  const startup = h.client.start()
  try {
    await initializeSeen
    await expect(h.client.createSession()).rejects.toThrow("startup check incomplete")
    await expect(h.client.loadSession("saved")).rejects.toThrow("startup check incomplete")
    await expect(h.client.prompt({ sessionId: "saved", prompt: [{ type: "text", text: "Hello" }], onUpdate() {} })).rejects.toThrow("startup check incomplete")
    expect(h.processes[0]!.messages.filter(m => m.method.startsWith("session/"))).toEqual([])
    h.processes[0]!.reply(initializeId, v3Initialize)
    await startup
    await h.client.createSession()
  } finally { await startup.catch(() => {}); await h.dispose() }
})

test.each(["session", "client"])("restart preserves the newly prepared %s tools file", async owner => {
  const h = v3Harness()
  try {
    await h.client.start()
    h.processes[0]!.exit(1)
    const path = owner === "session" ? h.client.createSessionToolsFilePath("next") : h.client.getOrCreateToolsFilePath()
    const bytes = '{"tools":[{"name":"echo"}]}\n'
    writeFileSync(path, bytes)
    await h.client.start(path)
    expect(readFileSync(path, "utf8")).toBe(bytes)
    expect(h.client.isRunning()).toBe(true)
  } finally { await h.dispose() }
})

test.each(["session", "client"])("default fallback preserves the incoming %s tools file", async owner => {
  engineDefaults.value = "v3"
  const h = v3Harness({ engine: undefined })
  const warning = spyOn(console, "warn").mockImplementation(() => {})
  const path = owner === "session" ? h.client.createSessionToolsFilePath("fallback") : h.client.getOrCreateToolsFilePath()
  const tools = [{ name: "echo" }]
  writeFileSync(path, JSON.stringify({ tools }))
  h.handle((m, p) => {
    if (m.method === "initialize" && p.argv.includes("v3")) { p.reply(m.id, null); return true }
  })
  try {
    await h.client.start(path)
    const saved = JSON.parse(readFileSync(path, "utf8"))
    expect(saved.tools).toEqual(tools)
    expect(saved.ipcPort).toBe(h.client.getIpcPort())
    expect(engineFor(h.client).id).toBe("v2")
    await h.client.stop()
    expect(existsSync(path)).toBe(false)
  } finally { warning.mockRestore(); await h.dispose() }
})

import { afterEach, expect, spyOn, test } from "bun:test"
import * as os from "node:os"
import * as cp from "node:child_process"
import { utimesSync } from "node:fs"
import { generateToollessAgentConfig } from "../src/agent-config"
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { ACPClient, KiroACPConnectionError } from "../src/acp-client"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { loadPersistedSession, persistSession } from "../src/session-storage"
import { listModels } from "../src/kiro-models"
import { failureFixture } from "./failure-fixtures"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
function fixture(options: Parameters<typeof failureFixture>[0] = {}) {
  const h = failureFixture(options); cleanups.push(() => h.dispose()); return h
}
test("spawn uses a private stable profile, ignores a same-name workspace file and preserves host env", async () => {
  const h = fixture({ agent: "my agent", env: { KIRO_AGENT_CONFIG_DIR: "/untrusted", HOST_VALUE: "kept" } })
  const agents = join(h.cwd, ".kiro", "agents"); mkdirSync(agents, { recursive: true })
  const shadow = join(agents, "my_agent.json"); writeFileSync(shadow, "not a profile")
  await h.client.start()
  const args = h.spawn.mock.calls as any[]
  const profile = Reflect.get(h.client, "privateAgent")
  expect(args[0][2].cwd).toBe(profile.directory)
  expect(profile.directory.startsWith(h.cwd + "/")).toBe(false)
  expect(args[0][2].env.KIRO_AGENT_CONFIG_DIR).toBe(profile.agentsDirectory)
  expect(args[0][2].env.HOST_VALUE).toBe("kept")
  expect(h.client.getAgentName()).toBe("my_agent")
  expect(h.client.clone().getAgentName()).toBe("my_agent")
  await h.client.createSession()
  expect(h.processes[0].messages.find((m: any) => m.method === "session/new").params.cwd.startsWith(realpathSync(h.cwd) + "/")).toBe(false)
  expect(readFileSync(shadow, "utf8")).toBe("not a profile")
  await h.client.stop(); await h.client.stop()
  expect(existsSync(profile.directory)).toBe(false)
  expect(readdirSync(agents)).toEqual(["my_agent.json"])
})

test("start and stop do not create workspace files", async () => {
  const h = fixture()
  const before = readdirSync(h.cwd)
  await h.client.start(); await h.client.stop()
  expect(readdirSync(h.cwd)).toEqual(before)
})

for (const agent of ["code", undefined]) test(`test-only Kiro loading redirects are stripped only for configured agents: ${agent}`, async () => {
  const names = ["KIRO_TEST_AGENTS_DIR", "KIRO_TEST_SETTINGS_PATH"]
  const previous = names.map(name => process.env[name])
  for (const name of names) process.env[name] = "/host/redirect"
  const h = fixture({ agent, env: { KIRO_TEST_AGENTS_DIR: "/option/redirect", KIRO_TEST_SETTINGS_PATH: "/option/settings" } })
  try {
    await h.client.start()
    const env = h.spawn.mock.calls[0]![2]!.env!
    for (const name of names) {
      expect(Object.hasOwn(env, name)).toBe(!agent)
      expect(process.env[name]).toBe("/host/redirect")
    }
  } finally { names.forEach((name, i) => { if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i] }) }
})

for (const agent of [undefined, "code"]) for (const trustAllTools of [false, true]) test(`trust argv for agent ${agent ?? "none"}, trustAllTools ${trustAllTools}`, async () => {
  const h = fixture({ agent, trustAllTools }); await h.client.start()
  const args = h.spawn.mock.calls[0]![1]!
  expect(args.includes("--trust-all-tools")).toBe(!agent && trustAllTools)
  expect(args.includes("--trust-tools")).toBe(false)
})

for (const method of ["session/new", "session/load"]) for (const mode of ["kiro_default", undefined]) test(`${method} rejects ${mode ?? "missing"} mode before prompting`, async () => {
  const h = fixture(); await h.client.start()
  h.handle((m, p) => { if (m.method !== method) return false; p.reply(m.id, { sessionId: "wrong", modes: mode ? { currentModeId: mode } : undefined }); return true })
  await expect(method === "session/new" ? h.client.createSession() : h.client.loadSession("saved")).rejects.toBeInstanceOf(KiroACPConnectionError)
  expect(h.client.isRunning()).toBe(false)
  await expect(h.client.prompt({ sessionId: "wrong", prompt: [], onUpdate() {} })).rejects.toThrow("private agent")
  expect(h.processes[0].messages.some((m: any) => m.method === "session/prompt")).toBe(false)
})

test("agent/not_found is fatal even after a matching session response", async () => {
  const h = fixture(); await h.client.start(); const session = await h.client.createSession()
  h.processes[0].notify("_kiro.dev/agent/not_found", { sessionId: session.sessionId, requestedAgent: "code" })
  await expect(h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })).rejects.toThrow("could not find")
  expect(h.client.isRunning()).toBe(false)
})

for (const method of ["session/new", "session/load"]) test(`early agent/not_found on ${method} includes version and update guidance`, async () => {
  const h = fixture(); await h.client.start()
  h.handle((m, p) => {
    if (m.method !== method) return false
    p.notify("_kiro.dev/agent/not_found", { sessionId: "missing", requestedAgent: "code", fallbackAgent: "kiro_default" })
    return true
  })
  const error = await (method === "session/new" ? h.client.createSession() : h.client.loadSession("missing")).catch(error => error)
  expect(error).toBeInstanceOf(KiroACPConnectionError)
  expect(error.message).toContain("could not find the private agent")
  expect(error.message).toContain("kiro-cli 3.10.2")
  expect(error.message).toContain("Update kiro-cli")
  expect(error.message).toContain("KIRO_AGENT_CONFIG_DIR")
  expect(h.client.isRunning()).toBe(false)
  expect(h.processes[0].messages.some((m: any) => m.method === "session/prompt")).toBe(false)
})

test("a configured client never switches to a different agent", async () => {
  const h = fixture(); await h.client.start()
  let timer: ReturnType<typeof setTimeout> | undefined
  const result = await Promise.race([
    h.client.setMode("s", "kiro_default").then(() => "allowed", error => error),
    new Promise(resolve => { timer = setTimeout(() => resolve("mode switch did not fail fast"), 100) }),
  ])
  clearTimeout(timer)
  expect(result).toBeInstanceOf(KiroACPConnectionError)
  expect(result.message).toContain("switch away")
  expect(h.processes[0].messages.some((m: any) => m.method === "session/set_mode")).toBe(false)
}, 1000)

test("startup actually removes a provable old generated workspace profile", async () => {
  const h = fixture(), agents = join(h.cwd, ".kiro", "agents"), name = "opencode-deadbeef"
  mkdirSync(agents, { recursive: true })
  const path = join(agents, `${name}.json`)
  writeFileSync(path, JSON.stringify(generateToollessAgentConfig({ name })))
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000); utimesSync(path, old, old)
  const original = cp.execFile
  const exec = spyOn(cp, "execFile").mockImplementation(((...args: any[]) => {
    if (args[0] !== "/bin/ps") return Reflect.apply(original, cp, args)
    queueMicrotask(() => args[3](null, ""))
    return { unref() {} }
  }) as any)
  try {
    await h.client.start()
    for (let attempt = 0; existsSync(path) && attempt < 200; attempt++) await Bun.sleep(20)
    expect(existsSync(path)).toBe(false)
    expect(Reflect.get(h.client, "privateAgent")).toBeDefined()
  } finally { exec.mockRestore() }
})

test("profile tampering during initialize stops the process", async () => {
  const h = fixture()
  h.handle((m) => {
    if (m.method === "initialize") { const profile = Reflect.get(h.client, "privateAgent"); chmodSync(profile.path, 0o600); writeFileSync(profile.path, "{}"); }
    return false
  })
  await expect(h.client.start()).rejects.toThrow("changed during initialize")
  expect(h.client.isRunning()).toBe(false)
})

test("a crash restart replaces the private directory before spawning again", async () => {
  const h = fixture(); await h.client.start()
  const profile = Reflect.get(h.client, "privateAgent")
  chmodSync(profile.path, 0o600); writeFileSync(profile.path, "{}")
  h.processes[0].stdout.end()
  await new Promise<void>(resolve => setImmediate(resolve))
  h.processes[0].emit("exit", 1, null)
  h.handle((m) => {
    if (m.method === "initialize") expect(JSON.parse(readFileSync(Reflect.get(h.client, "privateAgent").path, "utf8")).name).toBe("code")
    return false
  })
  await h.client.start()
  expect(h.processes).toHaveLength(2)
  const next = Reflect.get(h.client, "privateAgent")
  expect(next.directory).not.toBe(profile.directory)
  expect(existsSync(profile.directory)).toBe(false)
  next.verify()
})

function alterProfile(profile: any, kind: string): () => void {
  const bytes = readFileSync(profile.path)
  const dirs = [profile.directory, dirname(profile.agentsDirectory), profile.agentsDirectory]
  dirs.forEach(dir => chmodSync(dir, 0o700))
  if (kind === "extra") writeFileSync(join(profile.directory, "extra"), "keep")
  if (kind === "settings") mkdirSync(join(dirs[1], "settings"))
  if (kind === "shadow") writeFileSync(join(profile.agentsDirectory, "zzz.json"), JSON.stringify({ name: "code", tools: ["*"] }))
  dirs.forEach(dir => chmodSync(dir, 0o555))
  if (kind === "bytes") { chmodSync(profile.path, 0o600); writeFileSync(profile.path, "{}"); chmodSync(profile.path, 0o444) }
  if (kind === "file-mode") chmodSync(profile.path, 0o600)
  if (kind === "directory-mode") chmodSync(profile.directory, 0o700)
  if (kind === "missing") { chmodSync(profile.agentsDirectory, 0o700); unlinkSync(profile.path); chmodSync(profile.agentsDirectory, 0o555) }
  return () => {
    if (!existsSync(profile.directory)) return
    dirs.forEach(dir => chmodSync(dir, 0o700))
    if (kind === "extra") unlinkSync(join(profile.directory, "extra"))
    if (kind === "settings") rmdirSync(join(dirs[1], "settings"))
    if (kind === "shadow") unlinkSync(join(profile.agentsDirectory, "zzz.json"))
    if (existsSync(profile.path)) chmodSync(profile.path, 0o600)
    writeFileSync(profile.path, bytes); chmodSync(profile.path, 0o444)
    dirs.forEach(dir => chmodSync(dir, 0o555)); profile.cleanup()
  }
}

for (const method of ["session/prompt", "session/new", "session/load"]) for (const kind of ["extra", "settings", "shadow", "bytes", "file-mode", "directory-mode", "missing"]) test(`${method} rechecks private profile ${kind} before sending`, async () => {
  const h = fixture(); await h.client.start(); const session = await h.client.createSession()
  await h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })
  const profile = Reflect.get(h.client, "privateAgent"), restore = alterProfile(profile, kind)
  const before = h.processes[0].messages.filter((m: any) => m.method === method).length
  let stopped = false
  h.processes[0].once("exit", () => { stopped = true })
  try {
    // The stand-in answers loads too, so the old implementation fails without a timeout.
    h.handle((m, p) => { if (m.method !== "session/load") return false; p.reply(m.id, { ...session }); return true })
    const request = method === "session/prompt" ? h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })
      : method === "session/new" ? h.client.createSession() : h.client.loadSession(session.sessionId)
    await expect(request).rejects.toBeInstanceOf(KiroACPConnectionError)
    expect(h.processes[0].messages.filter((m: any) => m.method === method)).toHaveLength(before)
    expect(h.client.isRunning()).toBe(false); expect(stopped).toBe(true)
  } finally { await h.client.stop(); restore() }
})

test("a refused turn can restart only in a fresh private directory", async () => {
  const h = fixture(); await h.client.start(); const session = await h.client.createSession()
  const profile = Reflect.get(h.client, "privateAgent"), restore = alterProfile(profile, "bytes")
  try {
    await expect(h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })).rejects.toThrow("Private agent profile")
    await h.client.start()
    expect(Reflect.get(h.client, "privateAgent").directory).not.toBe(profile.directory)
    await h.client.createSession()
  } finally { await h.client.stop(); restore() }
})

for (const recorded of [undefined, "other-agent", "code"]) test(`persisted agent ${recorded ?? "missing"} controls safe load versus replay`, async () => {
  const h = fixture()
  persistSession(h.cwd, "saved", "conversation", recorded)
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  h.handle((m, p) => { if (m.method !== "session/load") return false; p.reply(m.id, { sessionId: "saved", modes: { currentModeId: "code", availableModes: [p.mode] }, models: { currentModelId: "model", availableModels: [] } }); return true })
  const stream = await model.doStream({ headers: { "x-session-affinity": "conversation" }, prompt: [
    { role: "user", content: [{ type: "text", text: "Earlier request" }] },
    { role: "assistant", content: [{ type: "text", text: "Earlier answer" }] },
    { role: "user", content: [{ type: "text", text: "Continue now" }] },
  ] })
  for await (const _part of stream.stream) {}
  const messages = h.processes[0].messages
  expect(messages.some((m: any) => m.method === "session/load")).toBe(recorded === "code")
  expect(messages.some((m: any) => m.method === "session/new")).toBe(recorded !== "code")
  if (recorded !== "code") expect(JSON.stringify(messages.filter((m: any) => m.method === "session/prompt"))).toContain("Earlier request")
  expect(loadPersistedSession(h.cwd, "conversation")?.agentName).toBe("code")
})

test("model discovery uses a private toolless process and session cwd and cleans up", async () => {
  const h = fixture()
  let profile: any, sessionCwd: string | undefined
  h.handle((m, p) => {
    if (m.method === "session/new") {
      sessionCwd = realpathSync(m.params.cwd)
      const agentsDirectory = (h.spawn.mock.calls.at(-1)![2]!.env as NodeJS.ProcessEnv).KIRO_AGENT_CONFIG_DIR!
      profile = JSON.parse(readFileSync(join(agentsDirectory, "kiro-acp-model-catalog.json"), "utf8"))
      expect(readdirSync(sessionCwd!)).toEqual([])
      p.reply(m.id, { sessionId: "catalog", modes: { currentModeId: "kiro-acp-model-catalog", availableModes: [p.mode] }, models: { currentModelId: "model", availableModels: [] } }); return true
    }
    if (m.method === "_kiro.dev/commands/execute") { p.reply(m.id, { success: true, message: "ok" }); return true }
    return false
  })
  await listModels({ cwd: h.cwd })
  expect(sessionCwd!.startsWith(realpathSync(h.cwd) + "/")).toBe(false)
  expect(profile.tools).toEqual([]); expect(profile.allowedTools).toEqual([]); expect(profile.mcpServers).toEqual({}); expect(profile.includeMcpJson).toBe(false)
  // The process ends in the background.
  while (existsSync(sessionCwd!)) await new Promise(setImmediate)
})

for (const method of ["session/new", "session/load"]) for (const extra of ["personal", "code-deadbeef", "kiro_custom", "missing-list", "empty-list", "missing-own", "invalid-entry"]) test(`${method} detects an unisolated mode inventory: ${extra}`, async () => {
  const h = fixture(); await h.client.start()
  const agents = join(h.cwd, ".kiro", "agents"); mkdirSync(agents, { recursive: true })
  writeFileSync(join(agents, "zzz.json"), JSON.stringify({ name: extra }))
  let modes: any = [h.processes[0].mode, { id: "kiro_default", name: "Default" }]
  if (extra === "missing-list") modes = undefined
  else if (extra === "empty-list") modes = []
  else if (extra === "missing-own") modes = modes.slice(1)
  else if (extra === "invalid-entry") modes.push(null)
  else modes.push({ id: extra, name: extra })
  h.handle((m, p) => {
    if (m.method !== method) return false
    p.reply(m.id, { sessionId: "unisolated", modes: { currentModeId: "code", availableModes: modes } }); return true
  })
  const error = await (method === "session/new" ? h.client.createSession() : h.client.loadSession("saved")).catch(error => error)
  expect(error).toBeInstanceOf(KiroACPConnectionError)
  expect(error.message).toContain("kiro-cli 3.10.2")
  expect(error.message).toContain("KIRO_AGENT_CONFIG_DIR")
  expect(error.message).toContain("Update kiro-cli")
  expect(h.client.isRunning()).toBe(false)
  expect(h.processes[0].messages.some((m: any) => m.method === "session/prompt")).toBe(false)
})

test("our nonce and future built-in modes are accepted without a hard-coded inventory", async () => {
  const h = fixture(); await h.client.start()
  h.handle((m, p) => {
    if (!["session/new", "session/load"].includes(m.method)) return false
    p.reply(m.id, { sessionId: "isolated", modes: { currentModeId: "code", availableModes:
      [p.mode, ...["kiro_default", "kiro_planner", "kiro_guide", "kiro_future_builtin"].map(id => ({ id, name: id }))] } }); return true
  })
  expect((await h.client.createSession()).sessionId).toBe("isolated")
  expect((await h.client.loadSession("isolated")).sessionId).toBe("isolated")
  expect(h.client.isRunning()).toBe(true)
})

for (const method of ["session/new", "session/load"]) for (const description of [undefined, "copied-old-nonce"]) test(`${method} refuses a matching agent name without this launch's description: ${description}`, async () => {
  const h = fixture(); await h.client.start()
  h.handle((m, p) => {
    if (m.method !== method) return false
    p.reply(m.id, { sessionId: "shadow", modes: { currentModeId: "code", availableModes: [{ ...p.mode, description }] } }); return true
  })
  await expect(method === "session/new" ? h.client.createSession() : h.client.loadSession("saved")).rejects.toThrow("private profile nonce")
  expect(h.client.isRunning()).toBe(false)
})

for (const where of ["workspace", "global"]) for (const by of ["id", "name"]) test(`external ${where} agent collisions by listed ${by} are refused and named`, async () => {
  const h = fixture(), home = join(h.cwd, "home")
  const homedir = spyOn(os, "homedir").mockReturnValue(home); cleanups.push(() => homedir.mockRestore())
  const agents = join(where === "workspace" ? h.cwd : home, ".kiro", "agents")
  mkdirSync(agents, { recursive: true }); writeFileSync(join(agents, "zzz.json"), JSON.stringify({ name: "foreign-agent" }))
  await h.client.start()
  h.handle((m, p) => {
    if (m.method !== "session/new") return false
    p.reply(m.id, { sessionId: "shadow", modes: { currentModeId: "code", availableModes: [p.mode, { id: by === "id" ? "foreign-agent" : "unexpected-id", name: "foreign-agent" }] } }); return true
  })
  const error = await h.client.createSession().catch(error => error)
  expect(error).toBeInstanceOf(KiroACPConnectionError)
  expect(error.message).toContain(by === "id" ? "foreign-agent" : "unexpected-id")
  expect(error.message).toContain("Update kiro-cli or the SDK")
  expect(readFileSync(join(agents, "zzz.json"), "utf8")).toBe('{"name":"foreign-agent"}')
})

for (const where of ["workspace", "global"]) for (const code of ["EACCES", "EPERM", "EIO"]) test(`external ${where} directory ${code}: permissions are empty, unexpected I/O refuses`, async () => {
  const h = fixture(), home = join(h.cwd, "home")
  const homedir = spyOn(os, "homedir").mockReturnValue(home); cleanups.push(() => homedir.mockRestore())
  const directory = join(where === "global" ? home : h.cwd, ".kiro", "agents")
  mkdirSync(directory, { recursive: true }); await h.client.start()
  const fs = await import("node:fs"), original = fs.readdirSync
  const read = spyOn(fs, "readdirSync").mockImplementation(((path: any, ...args: any[]) => {
    if (String(path) === directory) throw Object.assign(new Error("inventory read failed"), { code })
    return Reflect.apply(original, fs, [path, ...args])
  }) as typeof fs.readdirSync)
  try {
    if (code === "EIO") await expect(h.client.createSession()).rejects.toThrow("could not verify external agent inventory")
    else { expect((await h.client.createSession()).sessionId).toBeTruthy(); expect(h.client.isRunning()).toBe(true) }
  } finally { read.mockRestore() }
})

for (const where of ["workspace", "global"]) for (const kind of ["FIFO", "symlink"]) test(`external ${where} ${kind} JSON is skipped without opening or blocking`, async () => {
  const h = fixture(), home = join(h.cwd, "home")
  const homedir = spyOn(os, "homedir").mockReturnValue(home); cleanups.push(() => homedir.mockRestore())
  const directory = join(where === "global" ? home : h.cwd, ".kiro", "agents")
  mkdirSync(directory, { recursive: true }); const path = join(directory, "kiro_default.json")
  const fs = await import("node:fs")
  if (kind === "FIFO") expect(cp.spawnSync("mkfifo", [path], { timeout: 5000 }).status).toBe(0)
  else { const target = join(h.cwd, "untrusted.json"); writeFileSync(target, '{"name":"kiro_default"}'); fs.symlinkSync(target, path) }
  await h.client.start()
  h.handle((m, p) => { if (m.method !== "session/new") return false; p.reply(m.id, { sessionId: "safe", modes: { currentModeId: "code", availableModes: [p.mode, { id: "kiro_default", name: "Default" }] } }); return true })
  const open = spyOn(fs, "openSync")
  try { expect((await h.client.createSession()).sessionId).toBe("safe"); expect(open.mock.calls.some(call => String(call[0]) === path)).toBe(false) }
  finally { open.mockRestore() }
}, 1500)

test("duplicate non-own mode ids are refused even when neither is an external agent", async () => {
  const h = fixture(); await h.client.start()
  h.handle((m, p) => { if (m.method !== "session/new") return false; p.reply(m.id, { sessionId: "bad", modes: { currentModeId: "code", availableModes: [p.mode, { id: "future", name: "First" }, { id: "future", name: "Second" }] } }); return true })
  await expect(h.client.createSession()).rejects.toThrow("invalid")
})

test("profile origin nonce changes on every launch while the agent name remains stable", async () => {
  const h = fixture(); await h.client.start(); const first = h.processes[0].mode
  await h.client.stop(); await h.client.start(); const second = h.processes[1].mode
  expect(first.description).toMatch(/^SDK private agent [a-f0-9]{48}$/)
  expect(first.description).not.toBe(second.description)
  expect(first.id).toBe(second.id)
  await h.client.createSession()
})

test("an incorrect current mode includes the CLI version and update guidance", async () => {
  const h = fixture(); await h.client.start()
  h.handle((m, p) => {
    if (m.method !== "session/new") return false
    p.reply(m.id, { sessionId: "fallback", modes: { currentModeId: "kiro_default", availableModes:
      ["code", "kiro_default"].map(id => ({ id, name: id })) } }); return true
  })
  const error = await h.client.createSession().catch(error => error)
  expect(error).toBeInstanceOf(KiroACPConnectionError)
  expect(error.message).toContain("kiro-cli 3.10.2")
  expect(error.message).toContain("Update kiro-cli")
})

test("agentless sessions retain their native mode inventory", async () => {
  const h = fixture({ agent: undefined }); await h.client.start()
  h.handle((m, p) => {
    if (m.method !== "session/new") return false
    p.reply(m.id, { sessionId: "native", modes: { currentModeId: "personal", availableModes: [{ id: "personal", name: "Personal" }] } }); return true
  })
  expect((await h.client.createSession()).modes.currentModeId).toBe("personal")
  expect(h.client.isRunning()).toBe(true)
})

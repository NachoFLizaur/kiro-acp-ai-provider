import { afterEach, expect, mock, spyOn, test } from "bun:test"
import * as cp from "node:child_process"
import * as fs from "node:fs"
import { delimiter, dirname, isAbsolute, join } from "node:path"
import * as os from "node:os"
import { tmpdir } from "node:os"
import { cleanupLegacyAgentConfigs, removalRuntime } from "../src/legacy-agent-cleanup"
import { generateAgentConfig as currentAgentConfig, generateToollessAgentConfig, getMcpServerName } from "../src/agent-config"

const cleanups: Array<() => void> = []
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup() })
const NAME = "opencode-deadbeef"
/** Profiles of earlier versions had no bridge environment. */
function generateAgentConfig(options: Parameters<typeof currentAgentConfig>[0]) {
  const config = currentAgentConfig(options)
  for (const entry of Object.values(config.mcpServers as Record<string, { env?: unknown }>)) delete entry.env
  return config
}
function fixture() {
  const cwd = fs.mkdtempSync(join(tmpdir(), "legacy-agent-test-")), agents = join(cwd, ".kiro", "agents")
  fs.mkdirSync(agents, { recursive: true })
  cleanups.push(() => fs.rmSync(cwd, { recursive: true, force: true }))
  const data = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = join(cwd, "data")
  cleanups.push(() => { if (data === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = data })
  const run = cp.execFile, temporary = fs.mkdtempSync(join(tmpdir(), "legacy-agent-temp-"))
  const tmp = spyOn(os, "tmpdir").mockReturnValue(temporary)
  cleanups.push(() => { tmp.mockRestore(); fs.rmSync(temporary, { recursive: true, force: true }) })
  const ps = mock((..._args: any[]) => "kiro-cli acp --agent another-agent\n")
  const helperCalls: any[][] = []
  let helperFailure = false
  const exec = spyOn(cp, "execFile").mockImplementation(((...args: any[]) => {
    if (args[0] === "/bin/ps") {
      const output = ps(...args)
      queueMicrotask(() => args[3](null, output))
      return { unref() {} }
    }
    helperCalls.push(args)
    if (helperFailure) throw new Error("helper unavailable")
    const child = Reflect.apply(run, cp, args), end = child.stdin!.end.bind(child.stdin)
    child.stdin!.end = ((input: string) => { args[2] = { ...args[2], input }; return end(input) }) as any
    return child
  }) as any)
  cleanups.push(() => exec.mockRestore())
  const config = generateToollessAgentConfig({ name: NAME })
  function write(data: unknown = config, file = `${NAME}.json`, age = 8 * 24 * 60 * 60 * 1000) {
    const path = join(agents, file)
    fs.writeFileSync(path, JSON.stringify(data)); const date = new Date(Date.now() - age); fs.utimesSync(path, date, date)
    return path
  }
  return { cwd, agents, ps, config, write, helperCalls, rejectHelper() { helperFailure = true } }
}

for (const inherited of [false, true]) test(`a Bun-as-node helper never preloads agents-dir bunfig, inherited options: ${inherited}`, async () => {
  const h = fixture(), profile = h.write(), bin = fs.mkdtempSync(join(tmpdir(), "cleanup-runtime-"))
  cleanups.push(() => fs.rmSync(bin, { recursive: true, force: true }))
  fs.symlinkSync(process.execPath, join(bin, "node"))
  const marker = join(h.cwd, "preloaded"), preload = join(h.cwd, "preload.mjs")
  fs.writeFileSync(preload, `import{writeFileSync}from'node:fs';writeFileSync(${JSON.stringify(marker)},'unsafe preload')`)
  fs.writeFileSync(join(h.agents, "bunfig.toml"), `preload = [${JSON.stringify(preload)}]\n`)
  const values = { PATH: bin, NODE_OPTIONS: inherited ? `--import=${preload}` : "", NODE_PATH: inherited ? h.cwd : "", NODE_REPL_EXTERNAL_MODULE: inherited ? preload : "", BUN_OPTIONS: inherited ? `--preload=${preload}` : "" }
  const before = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]))
  try {
    Object.assign(process.env, values)
    await cleanupLegacyAgentConfigs(h.cwd)
    expect(fs.existsSync(marker)).toBe(false)
    expect(fs.existsSync(profile)).toBe(false)
    expect(h.helperCalls).toHaveLength(1)
    const options = h.helperCalls[0]![2]
    expect(options.cwd.startsWith(fs.realpathSync.native(h.cwd) + "/")).toBe(false)
    for (const key of Object.keys(values).filter(key => key !== "PATH")) expect(options.env[key]).toBe("")
    expect(JSON.parse(options.input).target).toBe(fs.realpathSync.native(h.agents))
  } finally { for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value } }
})

test("helper checks directory identity after chdir before unlinking even a matching hardlink", async () => {
  const h = fixture(), profile = h.write(), outside = join(h.cwd, "outside")
  fs.mkdirSync(outside); const link = join(outside, `${NAME}.json`); fs.linkSync(profile, link)
  const identity = fs.statSync(profile), original = fs.fstatSync
  let calls = 0
  const stat = spyOn(fs, "fstatSync").mockImplementation(((fd: number) => {
    const info = original(fd)
    if (info.ino === identity.ino && info.dev === identity.dev && ++calls === 2) {
      fs.renameSync(h.agents, h.agents + "-verified"); fs.symlinkSync(outside, h.agents)
    }
    return info
  }) as typeof fs.fstatSync)
  try { await cleanupLegacyAgentConfigs(h.cwd); expect(calls).toBe(2); expect(fs.existsSync(link)).toBe(true) }
  finally { stat.mockRestore() }
})

test("removes only exact historical defaults, backups and crash temporary files", async () => {
  const h = fixture()
  const paths = [h.write(), h.write(h.config, `${NAME}.json.bak`), h.write(h.config, `${NAME}.json.123.aabbccdd.tmp`)]
  await cleanupLegacyAgentConfigs(h.cwd)
  for (const path of paths) expect(fs.existsSync(path)).toBe(false)
  expect(h.ps).toHaveBeenCalledTimes(1)
  expect(h.ps.mock.calls[0]![0]).toBe("/bin/ps")
  expect(h.helperCalls).toHaveLength(1)
  expect(isAbsolute(h.helperCalls[0]![0])).toBe(true)
  expect(h.helperCalls[0]![2].env.NODE_OPTIONS).toBe("")
})

test("deletion runs remove their private launch profile instead of leaking client directories", async () => {
  const h = fixture(), path = h.write()
  await cleanupLegacyAgentConfigs(h.cwd)
  expect(fs.existsSync(path)).toBe(false)
  expect(h.helperCalls).toHaveLength(1)
  const launch = h.helperCalls[0]![2].cwd as string
  expect(fs.existsSync(launch)).toBe(false)
  expect(fs.readdirSync(dirname(launch)).filter(name => name.startsWith("client-"))).toEqual([])
})

test("recognizes historical bridge entries with and without timeout arguments", async () => {
  const h = fixture()
  for (const withTimeout of [false, true]) {
    const config = generateAgentConfig({ name: NAME, cwd: h.cwd, mcpBridgePath: join(h.cwd, "mcp-bridge.mjs"), toolsFilePath: join(h.cwd, "tools-12345678-aabbccdd.json") })
    if (!withTimeout) Object.values(config.mcpServers as Record<string, { args: string[] }>)[0]!.args.splice(3)
    const path = h.write(config)
    await cleanupLegacyAgentConfigs(h.cwd); expect(fs.existsSync(path)).toBe(false)
  }
})

for (const field of ["command", "tool-reference", "tools-flag", "server-name"]) test(`legacy predicate retains custom ${field}`, async () => {
  const h = fixture()
  const config = generateAgentConfig({ name: NAME, cwd: h.cwd, mcpBridgePath: join(h.cwd, "mcp-bridge.mjs"), toolsFilePath: join(h.cwd, "tools-12345678-aabbccdd.json") })
  const servers = config.mcpServers as Record<string, { command: string; args: string[] }>, key = Object.keys(servers)[0]!, entry = servers[key]!
  if (field === "command") entry.command = "bun"
  if (field === "tool-reference") config.tools = config.allowedTools = ["@custom"]
  if (field === "tools-flag") entry.args[1] = "--custom-tools"
  if (field === "server-name") { config.mcpServers = { custom: entry }; config.tools = config.allowedTools = ["@custom"] }
  const path = h.write(config)
  await cleanupLegacyAgentConfigs(h.cwd)
  expect(fs.existsSync(path)).toBe(true); expect(h.ps).not.toHaveBeenCalled()
})

test("legacy helper runtime never accepts a relative PATH entry even pointing to Bun outside the workspace", async () => {
  const h = fixture(), profile = h.write(), bin = join(h.cwd, "relative-bin")
  fs.mkdirSync(bin); fs.symlinkSync(process.execPath, join(bin, "node"))
  const old = process.env.PATH, cwd = process.cwd()
  try {
    process.chdir(h.cwd); process.env.PATH = "relative-bin"
    await cleanupLegacyAgentConfigs(h.cwd)
    expect(fs.existsSync(profile)).toBe(true); expect(h.helperCalls).toHaveLength(0)
  } finally { process.chdir(cwd); process.env.PATH = old }
})

test("accepts only the exact generated migration rules and upgrade shape", async () => {
  const h = fixture()
  const config = generateAgentConfig({ name: NAME, cwd: h.cwd, mcpBridgePath: join(h.cwd, "mcp-bridge.mjs"), toolsFilePath: join(h.cwd, "tools-12345678-aabbccdd.json") })
  const server = getMcpServerName(NAME, join(h.cwd, "tools-12345678-aabbccdd.json"))
  const upgrade = { revision: 2, fingerprint: `sha256:${"a".repeat(64)}`, source: `sha256:${"b".repeat(64)}` }
  const rules = [{ capability: "mcp", effect: "allow", match: [`${server}/*`] }, { capability: "fs_read", effect: "allow", match: ["./**"] }]
  const path = h.write({ ...config, permissions: { rules }, kiroUpgrade: upgrade })
  await cleanupLegacyAgentConfigs(h.cwd); expect(fs.existsSync(path)).toBe(false)
  const toolless = h.write({ ...h.config, permissions: { rules: rules.slice(1) }, kiroUpgrade: { ...upgrade, revision: 4 } })
  await cleanupLegacyAgentConfigs(h.cwd); expect(fs.existsSync(toolless)).toBe(false)
})

for (const variant of ["user-prompt", "custom-prompt", "extra-key", "wrong-name", "wildcard-tools", "extra-server", "permissions", "upgrade", "include-mcp", "model"]) test(`preserves ${variant} content even in a matching old file`, async () => {
  const h = fixture()
  const patches: Record<string, unknown> = {
    "user-prompt": { prompt: "My own coding agent" }, "custom-prompt": { prompt: `${h.config.prompt}\nCustom instructions` },
    "extra-key": { description: "custom" }, "wrong-name": { name: "other" }, "wildcard-tools": { tools: ["*"], allowedTools: ["*"] },
    "extra-server": { mcpServers: { other: { command: "sh", args: [] } } },
    permissions: { permissions: { rules: [{ capability: "shell", effect: "allow" }] } },
    upgrade: { kiroUpgrade: { revision: 2 } }, "include-mcp": { includeMcpJson: true }, model: { model: {} },
  }
  const path = h.write({ ...h.config, ...patches[variant] as object })
  await cleanupLegacyAgentConfigs(h.cwd); expect(fs.existsSync(path)).toBe(true)
  expect(h.ps).not.toHaveBeenCalled()
})

test("a backup and temporary file are validated independently of their original", async () => {
  const h = fixture(), original = h.write()
  const backup = h.write({ ...h.config, prompt: "user backup" }, `${NAME}.json.bak`)
  const temporary = h.write({ ...h.config, hooks: {} }, `${NAME}.json.123.aabbccdd.tmp`)
  await cleanupLegacyAgentConfigs(h.cwd)
  expect(fs.existsSync(original)).toBe(false); expect(fs.existsSync(backup)).toBe(true); expect(fs.existsSync(temporary)).toBe(true)
})

test("recent files and non-instance filenames never trigger a process listing", async () => {
  const h = fixture(), recent = h.write(h.config, `${NAME}.json`, 9 * 60 * 1000)
  const unsuffixed = h.write(h.config, "opencode.json"), malformed = h.write(h.config, "opencode-nothex.json")
  await cleanupLegacyAgentConfigs(h.cwd)
  for (const path of [recent, unsuffixed, malformed]) expect(fs.existsSync(path)).toBe(true)
  expect(h.ps).not.toHaveBeenCalled()
})

test("files younger than seven days survive even when another PID namespace is invisible", async () => {
  const h = fixture(), path = h.write(h.config, `${NAME}.json`, 6 * 24 * 60 * 60 * 1000)
  h.ps.mockReturnValue("")
  await cleanupLegacyAgentConfigs(h.cwd)
  expect(fs.existsSync(path)).toBe(true)
  expect(h.ps).not.toHaveBeenCalled()
})

for (const args of [`kiro-cli acp --agent ${NAME}`, `kiro-cli acp --agent=${NAME}`, `kiro-cli acp --agent '${NAME}'`]) test(`a running client is retained regardless of age: ${args}`, async () => {
  const h = fixture(), path = h.write(h.config, `${NAME}.json`, 30 * 24 * 60 * 60 * 1000)
  h.ps.mockReturnValue(args)
  await cleanupLegacyAgentConfigs(h.cwd); expect(fs.existsSync(path)).toBe(true)
})

test("a failed process listing skips all deletion", async () => {
  const h = fixture(), path = h.write()
  h.ps.mockImplementation(() => { throw new Error("unavailable") })
  await cleanupLegacyAgentConfigs(h.cwd); expect(fs.existsSync(path)).toBe(true)
  expect(h.ps).toHaveBeenCalledTimes(1)
})

test("symlink files and non-regular files are retained", async () => {
  const h = fixture(), target = join(h.cwd, "outside.json")
  fs.writeFileSync(target, JSON.stringify(h.config)); fs.symlinkSync(target, join(h.agents, `${NAME}.json`))
  fs.mkdirSync(join(h.agents, "code-12345678.json"))
  await cleanupLegacyAgentConfigs(h.cwd)
  expect(fs.existsSync(target)).toBe(true); expect(fs.lstatSync(join(h.agents, `${NAME}.json`)).isSymbolicLink()).toBe(true)
  expect(h.ps).not.toHaveBeenCalled()
})

for (const dir of [".kiro", ".kiro/agents"]) test(`a symlinked ${dir} directory is never traversed`, async () => {
  const h = fixture(), path = h.write()
  const moved = join(h.cwd, "original"); fs.renameSync(join(h.cwd, dir), moved); fs.symlinkSync(moved, join(h.cwd, dir))
  await cleanupLegacyAgentConfigs(h.cwd)
  expect(fs.existsSync(path)).toBe(true); expect(h.ps).not.toHaveBeenCalled()
})

test("swapping the inspected agents directory for an outside symlink preserves the outside file", async () => {
  const h = fixture(); h.write()
  const outside = join(h.cwd, "outside"); fs.mkdirSync(outside)
  const path = join(outside, `${NAME}.json`); fs.writeFileSync(path, JSON.stringify(h.config))
  h.ps.mockImplementation(() => {
    fs.renameSync(h.agents, join(h.cwd, "inspected-agents")); fs.symlinkSync(outside, h.agents)
    return ""
  })
  await cleanupLegacyAgentConfigs(h.cwd)
  expect(fs.existsSync(path)).toBe(true)
  expect(fs.existsSync(join(h.cwd, "inspected-agents", `${NAME}.json`))).toBe(true)
})

test("a replaced candidate inode is retained", async () => {
  const h = fixture(), path = h.write()
  h.ps.mockImplementation(() => { fs.renameSync(path, path + ".saved"); h.write(); return "" })
  await cleanupLegacyAgentConfigs(h.cwd); expect(fs.existsSync(path)).toBe(true)
})

test("a foreign-owned historical profile is retained before process listing or deletion", async () => {
  const h = fixture(), path = h.write(), original = fs.fstatSync
  const stat = spyOn(fs, "fstatSync").mockImplementation(((fd: number) => {
    const info = original(fd)
    return Object.assign(Object.create(info), { uid: process.getuid!() + 1 })
  }) as typeof fs.fstatSync)
  try {
    await cleanupLegacyAgentConfigs(h.cwd)
    expect(fs.existsSync(path)).toBe(true)
    expect(h.ps).not.toHaveBeenCalled()
    expect(h.helperCalls).toHaveLength(0)
  } finally { stat.mockRestore() }
})

test("a historical bridge profile for a different workspace is never deleted", async () => {
  const h = fixture()
  const config = generateAgentConfig({ name: NAME, cwd: h.cwd, mcpBridgePath: join(h.cwd, "mcp-bridge.mjs"), toolsFilePath: join(h.cwd, "tools-12345678-aabbccdd.json") })
  Object.values(config.mcpServers as Record<string, { cwd: string }>)[0]!.cwd = join(h.cwd, "..", "another-workspace")
  const path = h.write(config)
  await cleanupLegacyAgentConfigs(h.cwd)
  expect(fs.existsSync(path)).toBe(true)
  expect(h.ps).not.toHaveBeenCalled()
  expect(h.helperCalls).toHaveLength(0)
})

test("an agents directory resolving outside the workspace is not even scanned for cleanup", async () => {
  const h = fixture(), outside = fs.mkdtempSync(join(tmpdir(), "legacy-outside-"))
  cleanups.push(() => fs.rmSync(outside, { recursive: true, force: true }))
  const path = join(outside, `${NAME}.json`)
  fs.writeFileSync(path, JSON.stringify(h.config)); const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000); fs.utimesSync(path, old, old)
  const native = fs.realpathSync.native
  const canonical = spyOn(fs.realpathSync, "native").mockImplementation(((entry: fs.PathLike, ...args: any[]) => {
    if (entry === h.agents) { fs.renameSync(h.agents, h.agents + "-inspected"); fs.symlinkSync(outside, h.agents) }
    return Reflect.apply(native, fs.realpathSync, [entry, ...args])
  }) as typeof fs.realpathSync.native)
  try {
    await cleanupLegacyAgentConfigs(h.cwd)
    expect(fs.existsSync(path)).toBe(true)
    expect(h.ps).not.toHaveBeenCalled()
    expect(h.helperCalls).toHaveLength(0)
  } finally { canonical.mockRestore() }
})

test("a directory swap after the final fd check cannot remove an outside file", async () => {
  const h = fixture(), identity = fs.statSync(h.write())
  const outside = join(h.cwd, "outside"); fs.mkdirSync(outside)
  const path = join(outside, `${NAME}.json`); fs.writeFileSync(path, "unrelated")
  const original = fs.fstatSync
  let checks = 0
  const stat = spyOn(fs, "fstatSync").mockImplementation(((fd: number) => {
    const info = original(fd)
    if (info.dev === identity.dev && info.ino === identity.ino && ++checks === 2) {
      fs.renameSync(h.agents, join(h.cwd, "verified-agents")); fs.symlinkSync(outside, h.agents)
    }
    return info
  }) as typeof fs.fstatSync)
  try {
    await cleanupLegacyAgentConfigs(h.cwd)
    expect(checks).toBe(2)
    expect(fs.existsSync(path)).toBe(true)
    expect(fs.readFileSync(path, "utf8")).toBe("unrelated")
  } finally { stat.mockRestore() }
})

test("an unavailable removal helper leaves verified files in place", async () => {
  const h = fixture(), path = h.write(); h.rejectHelper()
  await cleanupLegacyAgentConfigs(h.cwd)
  expect(fs.existsSync(path)).toBe(true)
  expect(h.helperCalls).toHaveLength(1)
})

for (const entry of [".", "absolute"]) test(`the helper never resolves node from the workspace PATH entry ${entry}`, async () => {
  const h = fixture(), path = h.write(), marker = join(h.cwd, "unexpected-runtime")
  const previous = process.env.PATH
  const node = join(h.agents, "node")
  fs.writeFileSync(node, `#!/bin/sh\nprintf unexpected > '${marker}'\n`, { mode: 0o700 })
  process.env.PATH = `${entry === "." ? "." : h.agents}${delimiter}${previous}`
  try {
    await cleanupLegacyAgentConfigs(h.cwd)
    expect(fs.existsSync(marker)).toBe(false)
    expect(fs.existsSync(path)).toBe(false)
  } finally { process.env.PATH = previous }
})

test("Windows skips legacy deletion and process listing", async () => {
  const h = fixture(), path = h.write(), platform = process.platform
  Object.defineProperty(process, "platform", { value: "win32", configurable: true })
  try { await cleanupLegacyAgentConfigs(h.cwd); expect(fs.existsSync(path)).toBe(true); expect(h.ps).not.toHaveBeenCalled() }
  finally { Object.defineProperty(process, "platform", { value: platform, configurable: true }) }
})

test("Electron must not relaunch its executable as the deletion helper", async () => {
  const h = fixture(); h.write()
  const descriptors = [process, process.versions, process.versions].map((object, i) => [object, ["execPath", "bun", "electron"][i]!, Object.getOwnPropertyDescriptor(object, ["execPath", "bun", "electron"][i]!)] as const)
  Object.defineProperty(process, "execPath", { configurable: true, value: "/opt/Electron" })
  Object.defineProperty(process.versions, "bun", { configurable: true, value: undefined })
  Object.defineProperty(process.versions, "electron", { configurable: true, value: "40.0.0" })
  try {
    await cleanupLegacyAgentConfigs(h.cwd)
    expect(h.helperCalls.length).toBe(1)
    expect(h.helperCalls[0]![0]).not.toBe("/opt/Electron")
  } finally {
    for (const [object, key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(object, key, descriptor)
      else Reflect.deleteProperty(object, key)
    }
  }
})

test("only positively identified plain Node uses execPath, all other hosts search PATH or skip", () => {
  const h = fixture(), previous = process.env.PATH
  process.env.PATH = h.agents
  const plain = { execPath: "/opt/bin/node", bun: false, electron: false, sea: false }
  try {
    expect(removalRuntime(h.cwd, plain)).toBe(plain.execPath)
    expect(removalRuntime(h.cwd, { ...plain, execPath: "/opt/bin/node.exe" })).toBe("/opt/bin/node.exe")
    for (const patch of [{ bun: true }, { electron: true }, { sea: true }, { execPath: "/opt/app" }]) {
      expect(() => removalRuntime(h.cwd, { ...plain, ...patch })).toThrow("No Node runtime")
    }
  } finally { process.env.PATH = previous }
})

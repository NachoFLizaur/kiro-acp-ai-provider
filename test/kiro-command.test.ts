import { afterEach, expect, spyOn, test } from "bun:test"
import * as cp from "node:child_process"
import * as fs from "node:fs"
import { delimiter, join, isAbsolute } from "node:path"
import { tmpdir } from "node:os"
import { KiroACPError } from "../src/acp-client"
import { failureFixture } from "./failure-fixtures"
import { verifyAuth, verifyAuthAsync, verifyWorkspaceAuth, resetAuthCache } from "../src/kiro-auth"
import { kiroCliIdentity } from "../src/engine-selection"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { listModels } from "../src/kiro-models"
import { excludedDirectories, kiroLaunch, neutralKiroCwd, resolveKiroExecutable } from "../src/kiro-command"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); resetAuthCache() })
function fixture() {
  const h = failureFixture({ agent: undefined }); cleanups.push(() => h.dispose())
  const platform = process.platform, path = process.env.PATH, cwd = process.cwd()
  const bin = join(h.cwd, "trusted & spaced bin"); fs.mkdirSync(bin)
  const executable = join(bin, "KIRO-CLI.CMD")
  fs.writeFileSync(executable, "@exit /b 99\r\n")
  fs.writeFileSync(join(h.cwd, "kiro-cli.cmd"), "@exit /b 98\r\n")
  Object.defineProperty(process, "platform", { value: "win32", configurable: true })
  process.env.PATH = `${h.cwd};.;relative;${bin}`
  cleanups.push(() => { process.chdir(cwd); process.env.PATH = path; Object.defineProperty(process, "platform", { value: platform, configurable: true }) })
  return { ...h, bin, executable }
}

test("Windows agentless spawn resolves absolute PATH, ignores cwd/relative entries and quotes a cmd path", async () => {
  const h = fixture()
  await h.client.start()
  const [command, , options] = h.spawn.mock.calls[0]!
  expect(command).toBe(`"${fs.realpathSync.native(h.executable)}"`)
  expect(options!.cwd).toBe(h.cwd)
  expect(options!.shell).toMatch(/cmd\.exe$/i)
  expect(options!.env!.NoDefaultCurrentDirectoryInExePath).toBe("1")
  expect(command).not.toContain(join(h.cwd, "kiro-cli.cmd"))
})

test("Windows sync/async auth and version probes use neutral cwd and the forced search guard", async () => {
  const h = fixture(); process.chdir(h.cwd)
  const calls: Array<{ command: string; options: any }> = []
  const sync = spyOn(cp, "execFileSync").mockImplementation(((command: string, args: string[], options: any) => {
    calls.push({ command, options }); return args.includes("--version") ? "kiro-cli 3.10.2" : '{"accountType":"test"}'
  }) as typeof cp.execFileSync)
  const async = spyOn(cp, "execFile").mockImplementation(((command: string, args: string[], options: any, callback: Function) => {
    calls.push({ command, options }); queueMicrotask(() => callback(null, args.includes("--version") ? "kiro-cli 3.10.2" : '{"accountType":"test"}', ""))
    return undefined
  }) as typeof cp.execFile)
  cleanups.push(() => { sync.mockRestore(); async.mockRestore() })
  const env = { PATH: process.env.PATH!, PATHEXT: ".CMD", NoDefaultCurrentDirectoryInExePath: "0", nodefaultcurrentdirectoryinexepath: "0" }
  expect(verifyAuth({ env }).authenticated).toBe(true)
  expect((await verifyAuthAsync({ env, fresh: true })).authenticated).toBe(true)
  expect(calls).toHaveLength(4)
  for (const call of calls) {
    expect(call.command).toBe(`"${fs.realpathSync.native(h.executable)}"`)
    expect(call.options.cwd).toBe(fs.realpathSync.native(tmpdir()))
    expect(call.options.cwd).not.toBe(h.cwd)
    expect(call.options.env.NoDefaultCurrentDirectoryInExePath).toBe("1")
    expect(Object.hasOwn(call.options.env, "nodefaultcurrentdirectoryinexepath")).toBe(false)
  }
})

test("Windows model catalog remains in its private cwd with the search guard", async () => {
  const h = fixture()
  h.handle((m, p) => {
    if (m.method !== "session/new") return false
    p.reply(m.id, { sessionId: "catalog", modes: { currentModeId: p.mode.id, availableModes: [p.mode] }, models: { currentModelId: "", availableModels: [] } }); return true
  })
  expect(await listModels({ cwd: h.cwd })).toEqual([])
  const [command, , options] = h.spawn.mock.calls[0]!
  expect(command).toBe(`"${fs.realpathSync.native(h.executable)}"`)
  expect(options!.cwd).not.toBe(h.cwd)
  expect(options!.env!.NoDefaultCurrentDirectoryInExePath).toBe("1")
})

test("Windows resolution rejects cmd expansion paths; native executables need no shell", () => {
  const h = fixture(), unsafe = join(h.cwd, "unsafe%PATH%")
  fs.mkdirSync(unsafe); fs.writeFileSync(join(unsafe, "kiro-cli.cmd"), "@exit /b 99")
  fs.mkdirSync(join(h.cwd, "relative")); fs.writeFileSync(join(h.cwd, "relative", "kiro-cli.cmd"), "@exit /b 98")
  process.chdir(h.cwd)
  expect(resolveKiroExecutable({ PATH: `relative;${h.bin}`, PATHEXT: ".CMD" }, h.cwd)).toBe(fs.realpathSync.native(h.executable))
  expect(resolveKiroExecutable({ PATH: `${unsafe};${h.bin}`, PATHEXT: ".CMD" }, h.cwd)).toBe(fs.realpathSync.native(h.executable))
  expect(() => resolveKiroExecutable({ PATH: `${h.cwd};.;relative`, PATHEXT: ".CMD" }, h.cwd)).toThrow("absolute PATH")
  const launch = kiroLaunch(join(h.bin, "kiro-cli.exe"), { NoDefaultCurrentDirectoryInExePath: "0" })
  expect(isAbsolute(launch.command)).toBe(true); expect(launch.shell).toBe(false)
  expect(launch.env.NoDefaultCurrentDirectoryInExePath).toBe("1")
})

test("Windows PATH symlinks cannot point back into cwd", () => {
  const h = fixture(); fs.unlinkSync(h.executable); fs.symlinkSync(join(h.cwd, "kiro-cli.cmd"), h.executable)
  expect(() => resolveKiroExecutable({ PATH: h.bin, PATHEXT: ".CMD" }, h.cwd)).toThrow("absolute PATH")
})

test("Windows PATHEXT ignores unsupported script associations", () => {
  const h = fixture(); fs.writeFileSync(join(h.bin, "kiro-cli.JS"), "throw Error('not a CLI')")
  expect(resolveKiroExecutable({ PATH: h.bin, PATHEXT: ".JS;.CMD" }, h.cwd)).toBe(fs.realpathSync.native(h.executable))
})

test("Windows PATH and PATHEXT lookup is case-insensitive", () => {
  const h = fixture()
  expect(resolveKiroExecutable({ path: h.bin, pathext: ".cmd" }, h.cwd)).toBe(fs.realpathSync.native(h.executable))
})

test.skipIf(process.platform === "win32")("POSIX PATH candidates require executable permission", () => {
  const h = failureFixture(); cleanups.push(() => h.dispose())
  const first = join(h.cwd, "first"), second = join(h.cwd, "second")
  fs.mkdirSync(first); fs.mkdirSync(second)
  fs.writeFileSync(join(first, "kiro-cli"), "not executable"); fs.chmodSync(join(first, "kiro-cli"), 0o600)
  fs.writeFileSync(join(second, "kiro-cli"), "#!/bin/sh\nexit 99\n"); fs.chmodSync(join(second, "kiro-cli"), 0o700)
  expect(resolveKiroExecutable({ PATH: `${first}${delimiter}${second}` }, h.cwd)).toBe(fs.realpathSync.native(join(second, "kiro-cli")))
})

test.skipIf(process.platform === "win32")("POSIX resolution also ignores cwd and relative PATH entries", () => {
  const h = failureFixture(); cleanups.push(() => h.dispose())
  const cwd = process.cwd(); process.chdir(h.cwd); cleanups.push(() => process.chdir(cwd))
  const bin = join(h.cwd, "bin"), relative = join(h.cwd, "relative")
  fs.mkdirSync(bin); fs.mkdirSync(relative)
  for (const directory of [h.cwd, relative, bin]) { const path = join(directory, "kiro-cli"); fs.writeFileSync(path, "#!/bin/sh\nexit 99\n"); fs.chmodSync(path, 0o700) }
  const executable = resolveKiroExecutable({ PATH: `${h.cwd}${delimiter}relative${delimiter}${bin}` }, h.cwd)
  expect(executable).toBe(fs.realpathSync.native(join(bin, "kiro-cli")))
  expect(kiroLaunch(executable).shell).toBe(false)
})

function script(directory: string, name: string, log: string) {
  fs.mkdirSync(directory, { recursive: true })
  const path = join(directory, "kiro-cli")
  fs.writeFileSync(path, `#!/bin/sh\necho ${name} >> "${log}"\necho '{"accountType":"test"}'\n`); fs.chmodSync(path, 0o700)
  return path
}

test.skipIf(process.platform === "win32")("neither the workspace nor the host's directory supplies kiro-cli to a client or its login probes", async () => {
  const h = failureFixture(); cleanups.push(() => h.dispose())
  const cwd = process.cwd(), path = process.env.PATH, log = join(h.cwd, "ran")
  const workspace = join(h.cwd, "workspace"), host = join(h.cwd, "host"), bin = join(h.cwd, "bin")
  script(workspace, "workspace", log); script(host, "host", log)
  const trusted = script(bin, "trusted", log), env = { PATH: [workspace, host, bin].join(delimiter) }
  process.chdir(host); process.env.PATH = env.PATH + delimiter + path
  cleanups.push(() => { process.chdir(cwd); process.env.PATH = path })
  expect(resolveKiroExecutable(env, excludedDirectories(workspace))).toBe(fs.realpathSync.native(trusted))
  expect(resolveKiroExecutable(env, [workspace, join(h.cwd, "missing"), host])).toBe(fs.realpathSync.native(trusted))
  expect(kiroCliIdentity({ cwd: workspace, env })).toContain(fs.realpathSync.native(trusted))
  expect(verifyWorkspaceAuth(workspace, env).authenticated).toBe(true)
  expect(verifyWorkspaceAuth(workspace).authenticated).toBe(true)
  spyOn(h.client, "getCwd").mockReturnValue(workspace)
  spyOn(h.client, "prompt").mockRejectedValue(new KiroACPError("Internal error", -32603))
  resetAuthCache()
  const { stream } = await new KiroACPLanguageModel("model", { client: h.client }).doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })
  for await (const _ of stream) { /* the failed prompt probes the login */ }
  expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual(Array(6).fill("trusted"))
})

test.skipIf(process.platform === "win32")("starting a client and its login probe after a timeout use neither directory", async () => {
  const root = fs.mkdtempSync(join(tmpdir(), "lookup-")), log = join(root, "ran"), cwd = process.cwd()
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }), () => process.chdir(cwd))
  const workspace = join(root, "workspace"), host = join(root, "host"), bin = join(root, "bin")
  script(workspace, "workspace", log); script(host, "host", log)
  const trusted = fs.realpathSync.native(script(bin, "trusted", log))
  process.chdir(host)
  const h = failureFixture({ cwd: workspace, engine: "v2", env: { PATH: [host, workspace, bin].join(delimiter) } })
  cleanups.push(() => h.dispose())
  await h.client.start()
  expect(h.spawn.mock.calls[0]![0]).toBe(trusted)
  h.handle(message => message.method === "session/new")
  await expect(Reflect.get(h.client, "sendRequest").call(h.client, "session/new", {}, 1)).rejects.toThrow("timed out")
  expect(new Set(fs.readFileSync(log, "utf8").trim().split("\n"))).toEqual(new Set(["trusted"]))
})

for (const platform of ["win32", "linux"]) test.skipIf(process.platform === "win32")(`${platform} lookup skips the workspace's node_modules/.bin, also through a link`, () => {
  const h = failureFixture(); cleanups.push(() => h.dispose())
  const original = process.platform, separator = platform === "win32" ? ";" : ":", name = platform === "win32" ? "kiro-cli.cmd" : "kiro-cli"
  Object.defineProperty(process, "platform", { value: platform, configurable: true })
  cleanups.push(() => Object.defineProperty(process, "platform", { value: original, configurable: true }))
  const workspace = join(h.cwd, "workspace"), store = join(h.cwd, "store/node_modules"), link = join(h.cwd, "link"), alias = join(h.cwd, "alias")
  const add = (directory: string) => { fs.mkdirSync(directory, { recursive: true }); fs.writeFileSync(join(directory, name), "#!/bin/sh\n"); fs.chmodSync(join(directory, name), 0o700); return directory }
  const own = add(join(workspace, "packages/a/node_modules/.bin")), linked = add(join(store, ".bin")), local = add(join(workspace, ".local/bin"))
  fs.symlinkSync(store, join(workspace, "node_modules")); fs.symlinkSync(own, link); fs.symlinkSync(workspace, alias)
  const resolved = (root: string, ...entries: string[]) => resolveKiroExecutable({ PATH: entries.join(separator), PATHEXT: ".CMD" }, root)
  for (const root of [workspace, alias])
    expect(resolved(root, own, `${own}/`, link, join(root, "node_modules/.bin"), local)).toBe(fs.realpathSync.native(join(local, name)))
  expect(resolved(workspace, linked)).toBe(fs.realpathSync.native(join(linked, name)))
})

test.skipIf(process.platform === "win32")("login probes answer when TMPDIR names a deleted directory", async () => {
  const h = failureFixture(); cleanups.push(() => h.dispose())
  const bin = join(h.cwd, "bin"), log = join(h.cwd, "ran"), temporary = process.env.TMPDIR
  script(bin, "trusted", log)
  const env = { PATH: bin }
  cleanups.push(() => { if (temporary === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = temporary })
  process.env.TMPDIR = join(h.cwd, "deleted")
  expect(verifyAuth({ env })).toMatchObject({ installed: true, authenticated: true })
  expect(await verifyAuthAsync({ env, fresh: true })).toMatchObject({ installed: true, authenticated: true })
  expect(neutralKiroCwd()).toBe(fs.realpathSync.native("/tmp"))
  const stat = fs.statSync, missing = spyOn(fs, "statSync").mockImplementation(((path: string) => path === "/tmp" ? stat(join(h.cwd, "deleted")) : stat(path)) as typeof fs.statSync)
  cleanups.push(() => missing.mockRestore())
  expect(neutralKiroCwd()).toBe("/")
})

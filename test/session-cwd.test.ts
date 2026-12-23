import { afterEach, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { createHash } from "node:crypto"
import { dirname, join, relative, isAbsolute, sep } from "node:path"
import { tmpdir } from "node:os"
import { ACPClient, KiroACPConnectionError } from "../src/acp-client"
import { getSessionFilePath } from "../src/session-storage"
import { failureFixture } from "./failure-fixtures"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
function fixture(agent: string | null = "code") {
  const h = failureFixture({ agent: agent ?? undefined })
  const data = fs.mkdtempSync(join(tmpdir(), "session-cwd-data-"))
  process.env.XDG_DATA_HOME = data
  cleanups.push(async () => { await h.dispose(); fs.rmSync(data, { recursive: true, force: true }) })
  h.handle((m, p) => {
    if (m.method !== "session/load") return false
    p.reply(m.id, { sessionId: m.params.sessionId, modes: { currentModeId: "code", availableModes: [p.mode] }, models: { currentModelId: "model", availableModels: [] } })
    return true
  })
  return { ...h, data }
}
function params(h: ReturnType<typeof fixture>, method: string) {
  return h.processes.at(-1).messages.filter((m: any) => m.method === method).at(-1).params
}
function outside(workspace: string, path: string) {
  const rel = relative(fs.realpathSync(workspace), fs.realpathSync(path))
  expect(rel !== "" && (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`))).toBe(true)
}

test("configured new and load use an empty private cwd while bridge and storage keep the workspace", async () => {
  const h = fixture(), tools = h.client.createSessionToolsFilePath("aabbccdd")
  fs.writeFileSync(tools, JSON.stringify({ tools: [] }))
  await h.client.start(tools)
  const session = await h.client.createSessionWithToolsPath(tools)
  const request = params(h, "session/new")
  outside(h.cwd, request.cwd)
  expect(request.cwd).not.toBe(h.spawn.mock.calls[0]![2]!.cwd)
  expect(fs.readdirSync(request.cwd)).toEqual([])
  expect(fs.statSync(request.cwd).mode & 0o777).toBe(0o700)
  expect(request.mcpServers[0].args.slice(-4)).toEqual(["--cwd", h.cwd, "--timeout-ms", String(h.client.toolTimeLimits.bridgeMs)])
  expect(h.client.getCwd()).toBe(h.cwd)
  expect(getSessionFilePath(h.cwd, "conversation")).toContain(join("sessions", createHash("md5").update(h.cwd).digest("hex").slice(0, 8)))
  await h.client.loadSession(session.sessionId, tools)
  expect(params(h, "session/load").cwd).toBe(request.cwd)
})

test("the private session cwd stays stable across stop and restart", async () => {
  const h = fixture(); await h.client.start()
  const session = await h.client.createSession(), cwd = params(h, "session/new").cwd
  outside(h.cwd, cwd)
  await h.client.stop()
  expect(fs.readdirSync(cwd)).toEqual([])
  await h.client.start(); await h.client.loadSession(session.sessionId)
  expect(params(h, "session/load").cwd).toBe(cwd)
})

test("clones and canonical workspace aliases share the session cwd, other workspaces do not", async () => {
  const h = fixture(); await h.client.start(); await h.client.createSession()
  const cwd = params(h, "session/new").cwd
  outside(h.cwd, cwd)
  const clone = h.client.clone(); cleanups.push(() => clone.stop())
  await clone.start(); await clone.createSession()
  expect(params(h, "session/new").cwd).toBe(cwd)
  const alias = join(h.data, "workspace-alias"); fs.symlinkSync(h.cwd, alias)
  const aliased = new ACPClient({ ...h.client.getOptions(), cwd: alias }); cleanups.push(() => aliased.stop())
  await aliased.start(); await aliased.createSession()
  expect(params(h, "session/new").cwd).toBe(cwd)
  const other = join(h.cwd, "other"); fs.mkdirSync(other)
  const client = new ACPClient({ ...h.client.getOptions(), cwd: other }); cleanups.push(() => client.stop())
  await client.start(); await client.createSession()
  expect(params(h, "session/new").cwd).not.toBe(cwd)
  outside(other, params(h, "session/new").cwd)
})

test("a crash restart changes the process directory but retains the session cwd", async () => {
  const h = fixture(); await h.client.start(); const session = await h.client.createSession()
  const cwd = params(h, "session/new").cwd
  outside(h.cwd, cwd)
  const first = h.spawn.mock.calls[0]![2]!.cwd
  h.processes[0].stdout.end(); await new Promise<void>(resolve => setImmediate(resolve)); h.processes[0].emit("exit", 1, null)
  await h.client.start(); await h.client.loadSession(session.sessionId)
  expect(h.spawn.mock.calls[1]![2]!.cwd).not.toBe(first)
  expect(params(h, "session/load").cwd).toBe(cwd)
})

test("the engine-flag retry keeps the same checked session cwd", async () => {
  const h = fixture(), seen: Array<string | undefined> = []
  h.handle((m, p) => {
    if (m.method !== "initialize") return false
    seen.push(Reflect.get(h.client, "privateSessionDirectory")?.directory)
    if (seen.length !== 1) return false
    p.stderr.write("error: unexpected argument '--agent-engine' found\n")
    queueMicrotask(() => { p.emit("exit", 2, null); p.stdout.end(); setImmediate(() => { p.stderr.end(); p.emit("close", 2, null) }) })
    return true
  })
  await h.client.start(); await h.client.createSession()
  outside(h.cwd, params(h, "session/new").cwd)
  expect(seen).toHaveLength(2)
  expect(seen[0]).toBe(params(h, "session/new").cwd)
  expect(seen[1]).toBe(seen[0])
})

for (const method of ["session/new", "session/load", "session/prompt"]) for (const kind of ["file", "directory", "mode", "link", "missing", "foreign-owner"]) test(`${method} refuses an altered private session cwd: ${kind}`, async () => {
  const h = fixture(); await h.client.start(); const session = await h.client.createSession()
  const cwd = params(h, "session/new").cwd, moved = cwd + ".moved", other = join(h.data, "outside")
  fs.mkdirSync(other); fs.writeFileSync(join(other, "untouched"), "outside")
  let stat: { mockRestore(): void } | undefined
  if (kind === "file") fs.writeFileSync(join(cwd, "unexpected"), "keep")
  if (kind === "directory") fs.mkdirSync(join(cwd, ".kiro"))
  if (kind === "mode") fs.chmodSync(cwd, 0o755)
  if (kind === "link") { fs.renameSync(cwd, moved); fs.symlinkSync(other, cwd) }
  if (kind === "missing") fs.rmdirSync(cwd)
  if (kind === "foreign-owner") {
    const original = fs.lstatSync
    stat = spyOn(fs, "lstatSync").mockImplementation(((path: fs.PathLike) => {
      const info = original(path)
      return path === cwd ? Object.assign(Object.create(info), { uid: process.getuid!() + 1 }) : info
    }) as typeof fs.lstatSync)
  }
  const before = h.processes[0].messages.filter((m: any) => m.method === method).length
  try {
    const request = method === "session/new" ? h.client.createSession() : method === "session/load" ? h.client.loadSession(session.sessionId)
      : h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })
    await expect(request).rejects.toBeInstanceOf(KiroACPConnectionError)
    expect(h.client.isRunning()).toBe(false)
    expect(h.processes[0].messages.filter((m: any) => m.method === method)).toHaveLength(before)
    expect(fs.readFileSync(join(other, "untouched"), "utf8")).toBe("outside")
  } finally {
    stat?.mockRestore()
    if (kind === "file") fs.unlinkSync(join(cwd, "unexpected"))
    if (kind === "directory") fs.rmdirSync(join(cwd, ".kiro"))
    if (kind === "mode") fs.chmodSync(cwd, 0o700)
    if (kind === "link") { fs.unlinkSync(cwd); fs.renameSync(moved, cwd) }
    if (kind === "missing") fs.mkdirSync(cwd, { mode: 0o700 })
  }
})

test("agentless sessions retain workspace cwd", async () => {
  const h = fixture(null); await h.client.start(); const session = await h.client.createSession()
  expect(params(h, "session/new").cwd).toBe(h.cwd)
  await h.client.loadSession(session.sessionId)
  expect(params(h, "session/load").cwd).toBe(h.cwd)
})

test("a non-empty stable session cwd is refused on a later launch before spawning", async () => {
  const h = fixture(); await h.client.start(); await h.client.createSession()
  const cwd = params(h, "session/new").cwd
  await h.client.stop(); fs.writeFileSync(join(cwd, "unexpected"), "keep")
  await expect(h.client.start()).rejects.toThrow("Private session cwd")
  expect(h.spawn).toHaveBeenCalledTimes(1)
  expect(fs.readFileSync(join(cwd, "unexpected"), "utf8")).toBe("keep")
})

test("a data home inside the workspace falls back outside it and removes only the empty fallback", async () => {
  const h = fixture(); process.env.XDG_DATA_HOME = join(h.cwd, "data")
  const before = fs.readdirSync(h.cwd)
  await h.client.start(); await h.client.createSession()
  const cwd = params(h, "session/new").cwd
  outside(h.cwd, cwd)
  expect(fs.readdirSync(h.cwd)).toEqual(before)
  await h.client.stop(); expect(fs.existsSync(cwd)).toBe(false)
})

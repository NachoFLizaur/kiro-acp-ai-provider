import { afterEach, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { join, dirname } from "node:path"
import { tmpdir } from "node:os"
import { createPrivateAgent, sweepPrivateAgents } from "../src/private-agent"
import { generateToollessAgentConfig } from "../src/agent-config"

const cleanups: Array<() => void> = []
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup() })
function fixture() {
  const root = fs.mkdtempSync(join(tmpdir(), "private-agent-test-"))
  const previous = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = join(root, "data")
  cleanups.push(() => {
    if (previous === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = previous
    fs.chmodSync(root, 0o700)
    function writable(path: string) { for (const entry of fs.readdirSync(path, { withFileTypes: true })) { if (entry.isDirectory()) { const child = join(path, entry.name); fs.chmodSync(child, 0o700); writable(child) } } }
    writable(root); fs.rmSync(root, { recursive: true, force: true })
  })
  const agent = createPrivateAgent(generateToollessAgentConfig({ name: "code" }))
  return { root, agent, parent: dirname(agent.directory) }
}

test("private profiles have exact read-only bytes and teardown is idempotent", () => {
  const { agent } = fixture()
  expect(fs.statSync(agent.path).mode & 0o777).toBe(0o444)
  for (const dir of [agent.directory, dirname(agent.agentsDirectory), agent.agentsDirectory]) expect(fs.statSync(dir).mode & 0o777).toBe(0o555)
  expect(() => agent.verify()).not.toThrow()
  agent.cleanup(); agent.cleanup()
  expect(fs.existsSync(agent.directory)).toBe(false)
})

test("altered bytes, writable modes and missing profiles are always refused", () => {
  const { agent } = fixture()
  const original = fs.readFileSync(agent.path, "utf8")
  fs.chmodSync(agent.path, 0o600); fs.writeFileSync(agent.path, "{}")
  expect(() => agent.verify()).toThrow("changed")
  fs.writeFileSync(agent.path, original); fs.chmodSync(agent.path, 0o444); agent.verify()
  fs.chmodSync(agent.path, 0o600)
  expect(() => agent.verify()).toThrow("changed")
  fs.chmodSync(agent.path, 0o444)
  fs.chmodSync(agent.agentsDirectory, 0o700); fs.unlinkSync(agent.path)
  fs.chmodSync(agent.agentsDirectory, 0o555)
  expect(() => agent.verify()).toThrow("unexpected content")
})

test("profile links and replaced directories fail closed without touching targets", () => {
  const { agent, root } = fixture()
  const target = join(root, "target.json"); fs.writeFileSync(target, "outside")
  fs.chmodSync(agent.agentsDirectory, 0o700); fs.unlinkSync(agent.path); fs.symlinkSync(target, agent.path)
  expect(() => agent.verify()).toThrow("regular")
  agent.cleanup()
  expect(fs.readFileSync(target, "utf8")).toBe("outside")
})

test("a byte-identical replacement private directory is rejected by inode identity", () => {
  const { agent, root } = fixture(), saved = join(root, "saved-profile")
  const original = fs.readFileSync(agent.path)
  fs.chmodSync(agent.directory, 0o700)
  fs.renameSync(agent.directory, saved)
  fs.cpSync(saved, agent.directory, { recursive: true, preserveTimestamps: true })
  fs.chmodSync(saved, 0o555); fs.chmodSync(agent.directory, 0o555)
  expect(fs.readFileSync(agent.path)).toEqual(original)
  expect(() => agent.verify()).toThrow("directory replaced")
  agent.cleanup()
  expect(fs.existsSync(agent.path)).toBe(true)
})

test("unexpected files keep a private directory intact on cleanup", () => {
  const { agent } = fixture()
  fs.chmodSync(agent.directory, 0o700); fs.writeFileSync(join(agent.directory, "user.txt"), "keep")
  agent.cleanup(); expect(fs.existsSync(agent.path)).toBe(true)
})

test("a workspace data home falls back without writing into the workspace", () => {
  const { root } = fixture()
  const workspace = join(root, "workspace"); fs.mkdirSync(workspace)
  process.env.XDG_DATA_HOME = join(workspace, "data")
  const agent = createPrivateAgent(generateToollessAgentConfig({ name: "code" }), workspace)
  try { expect(agent.directory.startsWith(workspace + "/")).toBe(false); expect(fs.readdirSync(workspace)).toEqual([]) } finally { agent.cleanup() }
})

test("a transient ENOENT after parent verification retries profile allocation in the preferred parent", () => {
  const { root, parent } = fixture(), workspace = join(root, "workspace")
  fs.mkdirSync(workspace)
  const original = fs.mkdtempSync
  let failed = false
  const create = spyOn(fs, "mkdtempSync").mockImplementation(((prefix: string, ...args: any[]) => {
    if (prefix === join(parent, "client-") && !failed) { failed = true; throw Object.assign(new Error("sibling removed parent"), { code: "ENOENT" }) }
    return Reflect.apply(original, fs, [prefix, ...args])
  }) as typeof fs.mkdtempSync)
  let agent: ReturnType<typeof createPrivateAgent> | undefined
  try {
    agent = createPrivateAgent(generateToollessAgentConfig({ name: "code" }), workspace)
    expect(failed).toBe(true)
    expect(dirname(agent.directory)).toBe(parent)
    agent.verify()
  } finally { create.mockRestore(); agent?.cleanup() }
})

function markDead(agent: ReturnType<typeof createPrivateAgent>, patch: Record<string, unknown> = {}) {
  const path = join(agent.directory, "owner.json")
  const marker = JSON.parse(fs.readFileSync(path, "utf8"))
  fs.chmodSync(path, 0o600); fs.writeFileSync(path, JSON.stringify({ ...marker, owner: marker.owner.replace(/[0-9]+$/, "987654321"), ...patch })); fs.chmodSync(path, 0o400)
}

for (const component of [".kiro", "agents"]) test(`stale sweep never follows a symlinked ${component} directory`, () => {
  const { agent, parent, root } = fixture(); markDead(agent)
  const source = component === ".kiro" ? join(agent.directory, ".kiro") : agent.agentsDirectory
  const target = join(root, "linked-target")
  fs.chmodSync(agent.directory, 0o700); fs.chmodSync(join(agent.directory, ".kiro"), 0o700); fs.chmodSync(source, 0o700)
  fs.renameSync(source, target); fs.symlinkSync(target, source)
  fs.chmodSync(target, 0o555)
  if (component === "agents") fs.chmodSync(join(agent.directory, ".kiro"), 0o555)
  fs.chmodSync(agent.directory, 0o555)
  const profile = component === ".kiro" ? join(target, "agents", "code.json") : join(target, "code.json")
  const kill = spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("dead"), { code: "ESRCH" }) })
  try { sweepPrivateAgents(parent); expect(fs.existsSync(profile)).toBe(true); expect(fs.statSync(target).mode & 0o777).toBe(0o555) }
  finally { kill.mockRestore() }
})

test("a valid-looking replacement marker cannot change its captured bytes", () => {
  const { agent } = fixture(), path = join(agent.directory, "owner.json")
  const marker = JSON.parse(fs.readFileSync(path, "utf8")); marker.created++
  fs.chmodSync(path, 0o600); fs.writeFileSync(path, JSON.stringify(marker)); fs.chmodSync(path, 0o400)
  expect(() => agent.verify()).toThrow("marker changed")
})

test("stale sweep retains markers belonging to another package", () => {
  const { agent, parent } = fixture(); markDead(agent, { package: "some-other-package" })
  const kill = spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("dead"), { code: "ESRCH" }) })
  try { sweepPrivateAgents(parent); expect(fs.existsSync(agent.path)).toBe(true) } finally { kill.mockRestore() }
})
for (const status of ["ESRCH", "EPERM", "EINVAL", "alive"]) test(`stale sweep requires ESRCH, not ${status}`, () => {
  const { agent, parent } = fixture(); markDead(agent)
  const kill = spyOn(process, "kill").mockImplementation(() => { if (status !== "alive") throw Object.assign(new Error(status), { code: status }); return true })
  try { sweepPrivateAgents(parent); expect(fs.existsSync(agent.directory)).toBe(status !== "ESRCH") } finally { kill.mockRestore() }
})
for (const kind of ["other-host", "missing-marker", "extra-file", "foreign-owner", "link"]) test(`stale sweep retains ${kind}`, () => {
  const { agent, parent, root } = fixture(); markDead(agent)
  let restore = () => {}
  if (kind === "other-host") markDead(agent, { owner: `${"0".repeat(16)}-987654321` })
  if (kind === "missing-marker") { fs.chmodSync(agent.directory, 0o700); fs.unlinkSync(join(agent.directory, "owner.json")) }
  if (kind === "extra-file") { fs.chmodSync(agent.directory, 0o700); fs.writeFileSync(join(agent.directory, "extra"), "keep") }
  if (kind === "foreign-owner") {
    const original = fs.lstatSync
    const stat = spyOn(fs, "lstatSync").mockImplementation(((path: fs.PathLike) => { const info = original(path); return path === agent.directory ? Object.assign(Object.create(info), { uid: process.getuid!() + 1 }) : info }) as typeof fs.lstatSync)
    restore = () => stat.mockRestore()
  }
  if (kind === "link") { const link = join(parent, "client-link"); fs.symlinkSync(root, link); cleanups.push(() => fs.unlinkSync(link)) }
  const kill = spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("dead"), { code: "ESRCH" }) })
  try {
    sweepPrivateAgents(parent)
    if (kind !== "link") expect(fs.existsSync(agent.directory)).toBe(true)
    else expect(fs.lstatSync(join(parent, "client-link")).isSymbolicLink()).toBe(true)
  } finally { kill.mockRestore(); restore() }
})

test("Windows still checks profile bytes, types and read-only files", () => {
  const platform = process.platform
  Object.defineProperty(process, "platform", { value: "win32", configurable: true })
  try {
    const { agent } = fixture()
    agent.verify(); fs.chmodSync(agent.path, 0o600)
    expect(() => agent.verify()).toThrow("read-only")
    fs.chmodSync(agent.path, 0o444); agent.verify(); agent.cleanup()
  } finally { Object.defineProperty(process, "platform", { value: platform, configurable: true }) }
})

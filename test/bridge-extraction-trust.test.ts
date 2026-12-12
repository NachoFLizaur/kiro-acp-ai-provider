import { expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

async function embeddedClient(root: string) {
  const outdir = join(root, "bundle")
  const result = await Bun.build({ entrypoints: [join(import.meta.dir, "../src/acp-client.ts")], outdir, target: "bun", plugins: [{
    name: "embedded-bridge",
    setup(build) { build.onLoad({ filter: /mcp-bridge-source\.ts$/ }, () => ({ contents: 'export const MCP_BRIDGE_SOURCE = "bridge-source"', loader: "ts" })) },
  }] })
  expect(result.success).toBe(true)
  const { ACPClient } = await import(join(outdir, "acp-client.js"))
  return new ACPClient({ cwd: root, engine: "v3", agent: "code" })
}

for (const kind of ["data-link", "bridge-link", "writable", "cached-writable", "owner"]) test.skipIf(process.platform === "win32")(`embedded extraction refuses an untrusted directory: ${kind}`, async () => {
  const root = mkdtempSync(join(tmpdir(), "bridge-trust-"))
  const previous = process.env.XDG_DATA_HOME
  const data = join(root, "data"), bridge = join(data, "kiro-acp-ai-provider"), target = join(root, "target")
  process.env.XDG_DATA_HOME = data
  let restore = () => {}
  try {
    mkdirSync(target, { mode: 0o700 })
    if (kind === "data-link") symlinkSync(target, data)
    else {
      mkdirSync(data, { mode: 0o700 })
      if (kind === "bridge-link") symlinkSync(target, bridge)
      else if (kind === "writable") { mkdirSync(bridge, { mode: 0o700 }); chmodSync(bridge, 0o777) }
    }
    const client = await embeddedClient(root)
    const resolve = () => Reflect.get(client, "resolveBridgePath").call(client)
    if (kind === "owner") {
      const uid = spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1)
      restore = () => uid.mockRestore()
    }
    if (kind === "cached-writable") { resolve(); chmodSync(bridge, 0o777) }
    expect(resolve).toThrow("Unsafe MCP bridge extraction directory")
  } finally {
    restore()
    if (previous === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = previous
    rmSync(root, { recursive: true, force: true })
  }
})

test("Windows extraction skips POSIX mode checks without changing directory checks", async () => {
  const root = mkdtempSync(join(tmpdir(), "bridge-windows-mode-"))
  const previous = process.env.XDG_DATA_HOME, platform = Object.getOwnPropertyDescriptor(process, "platform")!
  const data = join(root, "data"), bridge = join(data, "kiro-acp-ai-provider")
  mkdirSync(bridge, { recursive: true, mode: 0o700 }); chmodSync(bridge, 0o777)
  process.env.XDG_DATA_HOME = data
  Object.defineProperty(process, "platform", { value: "win32" })
  try {
    const client = await embeddedClient(root)
    expect(Reflect.get(client, "resolveBridgePath").call(client)).toContain("mcp-bridge-")
  } finally {
    Object.defineProperty(process, "platform", platform)
    if (previous === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = previous
    rmSync(root, { recursive: true, force: true })
  }
})

for (const sticky of [false, true]) test.skipIf(process.platform === "win32")(`extraction ancestor writability requires the sticky bit: ${sticky}`, async () => {
  const root = mkdtempSync(join(tmpdir(), "bridge-ancestor-"))
  const previous = process.env.XDG_DATA_HOME
  const ancestor = join(root, "ancestor")
  mkdirSync(ancestor, { mode: 0o700 })
  chmodSync(ancestor, sticky ? 0o1777 : 0o777)
  process.env.XDG_DATA_HOME = join(ancestor, "data")
  try {
    const client = await embeddedClient(root)
    const resolve = () => Reflect.get(client, "resolveBridgePath").call(client)
    if (sticky) expect(resolve).not.toThrow()
    else expect(resolve).toThrow("Unsafe MCP bridge extraction directory")
  } finally {
    if (previous === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = previous
    rmSync(root, { recursive: true, force: true })
  }
})

for (const owner of ["foreign", "root", "current"]) test.skipIf(process.platform === "win32")(`extraction validates symlink ownership and returns a canonical path: ${owner}`, async () => {
  const root = mkdtempSync(join(tmpdir(), "bridge-link-owner-"))
  const previous = process.env.XDG_DATA_HOME
  const sticky = join(root, "sticky"), target = join(root, "target"), alias = join(sticky, "alias")
  mkdirSync(sticky, { mode: 0o700 }); chmodSync(sticky, 0o1777)
  mkdirSync(join(target, "data"), { recursive: true, mode: 0o700 })
  symlinkSync(target, alias)
  process.env.XDG_DATA_HOME = join(alias, "data")
  const inspect = fs.lstatSync, follow = fs.statSync
  const uid = process.getuid!()
  const owned = (info: any, value: number) => Object.assign(Object.create(Object.getPrototypeOf(info)), info, { uid: value })
  const lstat = spyOn(fs, "lstatSync").mockImplementation((path, ...args) => {
    const info = inspect(path, ...args)
    if (String(path) === sticky) return owned(info, 0)
    if (String(path) === alias) return owned(info, owner === "root" ? 0 : owner === "foreign" ? uid + 1 : uid)
    return info
  })
  const stat = spyOn(fs, "statSync").mockImplementation((path, ...args) => {
    const info = follow(path, ...args)
    return String(path) === sticky ? owned(info, 0) : info
  })
  try {
    const client = await embeddedClient(root)
    const resolve = () => Reflect.get(client, "resolveBridgePath").call(client)
    if (owner === "foreign") expect(resolve).toThrow("Unsafe MCP bridge extraction directory")
    else {
      const path = resolve()
      expect(path).toBe(fs.realpathSync(path))
      expect(path.startsWith(fs.realpathSync(target) + "/")).toBe(true)
      const other = join(root, "other")
      mkdirSync(other, { mode: 0o700 })
      fs.unlinkSync(alias)
      symlinkSync(other, alias)
      expect(resolve()).toBe(path)
      expect(fs.readFileSync(path, "utf8")).toBe("bridge-source")
    }
  } finally {
    lstat.mockRestore(); stat.mockRestore()
    if (previous === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = previous
    rmSync(root, { recursive: true, force: true })
  }
})

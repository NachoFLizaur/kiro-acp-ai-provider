import { expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

async function embeddedClient(root: string, engine: "v2" | "v3" = "v3") {
  const outdir = join(root, "bundle")
  const result = await Bun.build({ entrypoints: [join(import.meta.dir, "../src/acp-client.ts")], outdir, target: "bun", plugins: [{
    name: "embedded-bridge",
    setup(build) { build.onLoad({ filter: /mcp-bridge-source\.ts$/ }, () => ({ contents: 'export const MCP_BRIDGE_SOURCE = "bridge-source"', loader: "ts" })) },
  }] })
  expect(result.success).toBe(true)
  const { ACPClient } = await import(join(outdir, "acp-client.js"))
  return new ACPClient({ cwd: root, engine, agent: "code" })
}

async function extraction(body: (root: string, data: string, bridge: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "bridge-trust-")), previous = process.env.XDG_DATA_HOME
  const data = join(root, "data"), bridge = join(data, "kiro-acp-ai-provider")
  process.env.XDG_DATA_HOME = data
  try { await body(root, data, bridge) } finally {
    if (previous === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = previous
    rmSync(root, { recursive: true, force: true })
  }
}

for (const engine of ["v2", "v3"] as const) for (const kind of ["private-group", "group-ancestor", "writable-data", "data-link", "bridge-link", "foreign-ancestor"]) {
  test.skipIf(process.platform === "win32")(`${engine} extraction accepts a safe resolved directory: ${kind}`, () => extraction(async (root, data, bridge) => {
    const target = join(root, "target")
    let restore = () => {}
    if (kind === "data-link") { mkdirSync(target); symlinkSync(target, data) }
    else mkdirSync(data)
    if (kind === "bridge-link") { mkdirSync(target); symlinkSync(target, bridge) }
    else mkdirSync(bridge)
    if (kind === "private-group") {
      const mask = process.umask(0o002)
      try { fs.rmdirSync(bridge); mkdirSync(bridge) } finally { process.umask(mask) }
      expect(fs.statSync(bridge).mode & 0o777).toBe(0o775)
    }
    if (kind === "group-ancestor") chmodSync(root, 0o775)
    if (kind === "writable-data") chmodSync(data, 0o777)
    if (kind === "foreign-ancestor") {
      const inspect = fs.lstatSync, follow = fs.statSync
      const foreign = (info: any) => Object.assign(Object.create(Object.getPrototypeOf(info)), info, { uid: process.getuid!() + 1 })
      const lstat = spyOn(fs, "lstatSync").mockImplementation((path, ...args) => String(path) === root ? foreign(inspect(path, ...args)) : inspect(path, ...args))
      const stat = spyOn(fs, "statSync").mockImplementation((path, ...args) => String(path) === root ? foreign(follow(path, ...args)) : follow(path, ...args))
      restore = () => { lstat.mockRestore(); stat.mockRestore() }
    }
    try {
      const client = await embeddedClient(root, engine)
      const resolve = () => Reflect.get(client, "resolveBridgePath").call(client)
      const path = resolve()
      expect(path).toBe(fs.realpathSync(path))
      expect(readFileSync(path, "utf8")).toBe("bridge-source")
      expect(resolve()).toBe(path)
    } finally { restore() }
  }))
}

for (const kind of ["directory-mode", "directory-owner", "directory-group", "cached-directory", "file-mode", "file-owner", "file-group"]) {
  test.skipIf(process.platform === "win32")(`extraction refuses unsafe entries with a path and reason: ${kind}`, () => extraction(async (root, _data, bridge) => {
    mkdirSync(bridge, { recursive: true, mode: 0o700 })
    const client = await embeddedClient(root)
    const resolve = () => Reflect.get(client, "resolveBridgePath").call(client)
    const path = kind.startsWith("file") ? resolve() : bridge
    if (kind === "cached-directory") resolve()
    if (kind.endsWith("mode") || kind === "cached-directory") chmodSync(path, 0o777)
    const inspect = fs.lstatSync
    const lstat = spyOn(fs, "lstatSync").mockImplementation((entry, ...args) => {
      const info = inspect(entry, ...args)
      if (String(entry) !== path || (!kind.endsWith("owner") && !kind.endsWith("group"))) return info
      return Object.assign(Object.create(Object.getPrototypeOf(info)), info, kind.endsWith("owner")
        ? { uid: process.getuid!() + 1 } : { gid: process.getgid!() + 1, mode: info.mode | 0o020 })
    })
    try {
      expect(resolve).toThrow(path)
      expect(resolve).toThrow(kind.endsWith("owner") ? "owner" : kind.endsWith("group") ? "group" : "other-writable")
    } finally { lstat.mockRestore() }
  }))
}

for (const cached of [false, true]) test(`extracted bridge content is verified before every use: ${cached}`, () => extraction(async (root) => {
  const client = await embeddedClient(root)
  const resolve = () => Reflect.get(client, "resolveBridgePath").call(client)
  const path = resolve()
  writeFileSync(path, "tampered")
  if (!cached) Reflect.set(client, "resolvedBridgePath", undefined)
  expect(resolve).toThrow(path)
  expect(resolve).toThrow("content hash mismatch")
}))

test.skipIf(process.platform === "win32")("a bridge file writable by the primary group is accepted", () => extraction(async (root) => {
  const client = await embeddedClient(root)
  const resolve = () => Reflect.get(client, "resolveBridgePath").call(client)
  const path = resolve()
  chmodSync(path, 0o660)
  expect(fs.statSync(path).gid).toBe(process.getgid!())
  expect(resolve()).toBe(path)
}))

test("Windows extraction skips POSIX mode checks", () => extraction(async (root, _data, bridge) => {
  mkdirSync(bridge, { recursive: true, mode: 0o700 }); chmodSync(bridge, 0o777)
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!
  Object.defineProperty(process, "platform", { value: "win32" })
  try {
    const client = await embeddedClient(root)
    const resolve = () => Reflect.get(client, "resolveBridgePath").call(client)
    const path = resolve()
    chmodSync(path, 0o777)
    expect(resolve()).toBe(path)
  } finally { Object.defineProperty(process, "platform", platform) }
}))

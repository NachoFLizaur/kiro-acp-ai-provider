import { afterEach, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as childProcess from "node:child_process"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { createHash } from "node:crypto"
import { dirname, join } from "node:path"
import { bridgeFixture, bundledClient, embeddedSource, entryBridgePath } from "./helpers/bridge-fixture"

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

async function fixture() {
  const value = bridgeFixture()
  cleanups.push(value.cleanup)
  const { client } = await bundledClient(value.root)
  cleanups.push(() => client.stop())
  const directory = join(value.data, "kiro-acp-ai-provider", "bridge")
  const path = join(directory, `mcp-bridge-${createHash("sha256").update(embeddedSource).digest("hex")}.mjs`)
  return { ...value, client, directory, path }
}

function foreign(info: any) {
  return Object.assign(Object.create(Object.getPrototypeOf(info)), info, { uid: (process.getuid?.() ?? 0) + 1 })
}

function platformWindows() {
  const previous = Object.getOwnPropertyDescriptor(process, "platform")!
  Object.defineProperty(process, "platform", { value: "win32" })
  cleanups.push(() => Object.defineProperty(process, "platform", previous))
}

function temporaryRoots(root: string) {
  const environmentTemp = join(root, "environment-temp"), systemTemp = join(root, "system-temp")
  for (const path of [environmentTemp, systemTemp]) {
    fs.mkdirSync(path, { mode: 0o700 })
    fs.chmodSync(path, 0o700)
  }
  const temp = spyOn(os, "tmpdir").mockReturnValue(environmentTemp)
  const original = fs.realpathSync
  const realpath = spyOn(fs, "realpathSync").mockImplementation((entry, ...args) => String(entry) === "/tmp" ? original(systemTemp, ...args) : original(entry, ...args))
  Object.assign(realpath, { native: original.native })
  cleanups.push(() => { temp.mockRestore(); realpath.mockRestore() })
  return { environmentTemp, systemTemp }
}

test.skipIf(process.platform === "win32")("checks unsafe temporary roots before creating a directory", async () => {
  const { client, root, data } = await fixture()
  fs.mkdirSync(data, { mode: 0o700 }); fs.chmodSync(data, 0o777)
  const { environmentTemp, systemTemp } = temporaryRoots(root)
  fs.chmodSync(environmentTemp, 0o777); fs.chmodSync(systemTemp, 0o777)
  const create = spyOn(fs, "mkdtempSync")
  const mkdir = spyOn(fs, "mkdirSync")
  cleanups.push(() => { create.mockRestore(); mkdir.mockRestore() })
  expect(() => client.resolveBridgePath()).toThrow("group- or other-writable directory")
  expect(create).not.toHaveBeenCalled()
  expect(mkdir).not.toHaveBeenCalled()
  expect(fs.readdirSync(environmentTemp)).toEqual([])
  expect(fs.readdirSync(systemTemp)).toEqual([])
})

for (const unsafeRoot of [false, true]) test.skipIf(process.platform === "win32")(`preserves a substituted nonempty directory after rejection, unsafe root: ${unsafeRoot}`, async () => {
  const { client, root, data } = await fixture()
  fs.mkdirSync(data, { mode: 0o700 }); fs.chmodSync(data, 0o777)
  const { environmentTemp } = temporaryRoots(root)
  const victim = join(environmentTemp, "victim"), sentinel = join(victim, "sentinel")
  fs.mkdirSync(victim, { mode: 0o700 })
  fs.writeFileSync(sentinel, "preserve me")
  fs.chmodSync(unsafeRoot ? environmentTemp : victim, 0o777)
  const original = fs.mkdtempSync
  const create = spyOn(fs, "mkdtempSync").mockImplementation((prefix, ...args) => String(prefix).startsWith(environmentTemp) ? victim : original(prefix, ...args))
  cleanups.push(() => create.mockRestore())
  client.resolveBridgePath()
  expect(fs.existsSync(sentinel)).toBe(true)
  expect(fs.readFileSync(sentinel, "utf8")).toBe("preserve me")
})

test.skipIf(process.platform === "win32")("rejects a preferred ancestor without creating any directories", async () => {
  const { client, root, data } = await fixture()
  fs.chmodSync(root, 0o775)
  const mkdir = spyOn(fs, "mkdirSync")
  const create = spyOn(fs, "mkdtempSync")
  cleanups.push(() => { mkdir.mockRestore(); create.mockRestore() })
  client.resolveBridgePath()
  expect(fs.existsSync(data)).toBe(false)
  expect(mkdir.mock.calls.some(([path]) => String(path).startsWith(data))).toBe(false)
  expect(create.mock.calls.some(([path]) => String(path).startsWith(root))).toBe(false)
})

test("stopping removes only the known bridge from a temporary directory", async () => {
  const { client, root, data } = await fixture()
  fs.writeFileSync(data, "not a directory")
  temporaryRoots(root)
  const bridge = client.resolveBridgePath(), sentinel = join(dirname(bridge), "sentinel")
  fs.writeFileSync(sentinel, "preserve me")
  await client.stop()
  expect(fs.existsSync(bridge)).toBe(false)
  expect(fs.existsSync(sentinel)).toBe(true)
  expect(fs.readFileSync(sentinel, "utf8")).toBe("preserve me")
})

test("extracts content-addressed bytes into a canonical private directory", async () => {
  const { client, path } = await fixture()
  expect(client.resolveBridgePath()).toBe(fs.realpathSync(path))
  expect(fs.readFileSync(path, "utf8")).toBe(embeddedSource)
  if (process.platform !== "win32") {
    expect(fs.statSync(dirname(path)).mode & 0o777).toBe(0o700)
    expect(fs.statSync(path).mode & 0o777).toBe(0o600)
  }
})

for (const mode of [0o702, 0o775, 0o777, 0o1777]) test.skipIf(process.platform === "win32")(`refuses a writable preferred directory: ${mode.toString(8)}`, async () => {
  const { client, directory } = await fixture()
  fs.mkdirSync(directory, { recursive: true })
  fs.chmodSync(directory, mode)
  const result = client.resolveBridgePath()
  expect(dirname(result)).not.toBe(fs.realpathSync(directory))
  expect(fs.readFileSync(result, "utf8")).toBe(embeddedSource)
  expect(fs.statSync(directory).mode & 0o1777).toBe(mode)
})

for (const kind of ["directory", "ancestor", "file", "root-file"]) test.skipIf(process.platform === "win32" || (kind === "root-file" && process.getuid?.() === 0))(`checks a foreign-owned ${kind}`, async () => {
  const { client, directory, data, path } = await fixture()
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path, embeddedSource, { mode: 0o600 })
  const inode = fs.statSync(path).ino
  const original = fs.lstatSync
  const file = kind === "file" || kind === "root-file"
  const target = kind === "directory" ? directory : data
  const lstat = spyOn(fs, "lstatSync").mockImplementation((entry, ...args) => {
    const info = original(entry, ...args)
    return !file && String(entry) === target ? foreign(info) : info
  })
  const fstatOriginal = fs.fstatSync
  const fstat = spyOn(fs, "fstatSync").mockImplementation((fd, ...args) => {
    const info = fstatOriginal(fd, ...args)
    return file && info.ino === inode ? kind === "root-file" ? Object.assign(Object.create(Object.getPrototypeOf(info)), info, { uid: 0 }) : foreign(info) : info
  })
  cleanups.push(() => { lstat.mockRestore(); fstat.mockRestore() })
  const result = client.resolveBridgePath()
  if (file) {
    expect(result).toBe(fs.realpathSync(path))
    expect(fs.statSync(path).ino).not.toBe(inode)
  } else expect(result).not.toBe(fs.realpathSync(path))
  expect(fs.readFileSync(result, "utf8")).toBe(embeddedSource)
})

for (const mode of [0o602, 0o620, 0o640]) test.skipIf(process.platform === "win32")(`repairs group or other file permissions: ${mode.toString(8)}`, async () => {
  const { client, directory, path } = await fixture()
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path, embeddedSource)
  fs.chmodSync(path, mode)
  const inode = fs.statSync(path).ino
  expect(client.resolveBridgePath()).toBe(fs.realpathSync(path))
  expect(fs.statSync(path).mode & 0o777).toBe(0o600)
  expect(fs.statSync(path).ino).not.toBe(inode)
})

for (const kind of ["directory", "file-link", "directory-link", "fifo"]) test.skipIf(kind === "fifo" && process.platform === "win32")(`refuses a non-regular or linked extraction entry: ${kind}`, async () => {
  const { client, root, directory, path } = await fixture()
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (kind === "directory") fs.mkdirSync(path)
  else if (kind === "fifo") {
    expect(childProcess.spawnSync("mkfifo", [path], { timeout: 5000 }).status).toBe(0)
    fs.chmodSync(path, 0o600)
  }
  else if (kind === "file-link") {
    const target = join(root, "target.mjs")
    fs.writeFileSync(target, embeddedSource)
    fs.symlinkSync(target, path)
  } else {
    fs.rmdirSync(directory)
    const target = join(root, "target")
    fs.mkdirSync(target)
    fs.symlinkSync(target, directory, "junction")
  }
  expect(client.resolveBridgePath()).not.toBe(path)
})

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("private directory cannot borrow root ownership from its ancestors", async () => {
  const { client, directory } = await fixture()
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const original = fs.lstatSync
  const inspect = spyOn(fs, "lstatSync").mockImplementation((entry, ...args) => {
    const info = original(entry, ...args)
    return String(entry) === directory ? Object.assign(Object.create(Object.getPrototypeOf(info)), info, { uid: 0 }) : info
  })
  cleanups.push(() => inspect.mockRestore())
  expect(dirname(client.resolveBridgePath())).not.toBe(fs.realpathSync(directory))
})

test.skipIf(process.platform === "win32")("rechecks ancestors after creating private directories", async () => {
  const { client, data, directory } = await fixture()
  const original = fs.mkdirSync
  const create = spyOn(fs, "mkdirSync").mockImplementation((entry, ...args) => {
    const result = original(entry, ...args)
    if (String(entry) === directory) fs.chmodSync(data, 0o775)
    return result
  })
  cleanups.push(() => create.mockRestore())
  expect(client.resolveBridgePath().startsWith(data)).toBe(false)
})

for (const kind of ["sticky", "symlink"]) test.skipIf(process.platform === "win32")(`canonical temporary root supports a safe ${kind} ancestor`, async () => {
  const { client, root, data } = await fixture()
  fs.writeFileSync(data, "not a directory")
  const { environmentTemp } = temporaryRoots(root)
  if (kind === "sticky") fs.chmodSync(environmentTemp, 0o1777)
  else {
    const target = join(root, "real-temp")
    fs.renameSync(environmentTemp, target)
    fs.symlinkSync(target, environmentTemp)
  }
  expect(client.resolveBridgePath().startsWith(fs.realpathSync(environmentTemp))).toBe(true)
})

test.skipIf(process.platform === "win32")("extracted reads retain kernel no-follow and nonblocking guards", async () => {
  const { client, path } = await fixture()
  const open = spyOn(fs, "openSync")
  cleanups.push(() => open.mockRestore())
  client.resolveBridgePath()
  const reads = open.mock.calls.filter(([entry, flags]) => String(entry) === path && typeof flags === "number")
  expect(reads.length).toBeGreaterThan(0)
  for (const [, flags] of reads) {
    expect(Number(flags) & fs.constants.O_NOFOLLOW).toBe(fs.constants.O_NOFOLLOW)
    expect(Number(flags) & fs.constants.O_NONBLOCK).toBe(fs.constants.O_NONBLOCK)
  }
})

for (const kind of ["directory", "sticky-directory", "ancestor"]) test.skipIf(process.platform === "win32")(`cached repair refuses an unsafe ${kind}`, async () => {
  const { client, path, directory, data } = await fixture()
  client.resolveBridgePath()
  const tampered = embeddedSource.replace("packaged", "tampered")
  fs.writeFileSync(path, tampered)
  fs.chmodSync(kind === "ancestor" ? data : directory, kind === "sticky-directory" ? 0o1777 : 0o775)
  expect(client.resolveBridgePath()).not.toBe(path)
  expect(fs.readFileSync(path, "utf8")).toBe(tampered)
})

test("rechecks bytes after atomic rename before returning an extracted path", async () => {
  const { client, path } = await fixture()
  const original = fs.renameSync
  const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    original(from, to)
    if (String(to) === path) fs.writeFileSync(path, embeddedSource.replace("packaged", "tampered"))
  })
  cleanups.push(() => rename.mockRestore())
  const result = client.resolveBridgePath()
  expect(result).not.toBe(path)
  expect(fs.readFileSync(result, "utf8")).toBe(embeddedSource)
})

test("file size still rejects trailing bytes when the bounded read is short", async () => {
  const { client, directory, path } = await fixture()
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path, embeddedSource + ";", { mode: 0o600 })
  const inode = fs.statSync(path).ino
  const original = fs.readSync
  const read = spyOn(fs, "readSync").mockImplementation((fd: any, bytes: any, offset: any, length: any, position: any) => original(fd, bytes, offset, Math.min(length, Buffer.byteLength(embeddedSource)), position))
  cleanups.push(() => read.mockRestore())
  expect(client.resolveBridgePath()).toBe(path)
  expect(fs.statSync(path).ino).not.toBe(inode)
  expect(fs.readFileSync(path, "utf8")).toBe(embeddedSource)
})

test.skipIf(process.platform === "win32")("restrictive umask still creates usable private directories and files", async () => {
  const { client, directory } = await fixture()
  const mask = process.umask(0o777)
  try {
    const result = client.resolveBridgePath()
    expect(fs.readFileSync(result, "utf8")).toBe(embeddedSource)
    expect(fs.statSync(directory).mode & 0o777).toBe(0o700)
    expect(fs.statSync(result).mode & 0o777).toBe(0o600)
  } finally { process.umask(mask) }
})

test.skipIf(process.platform === "win32")("restores owner write access to an otherwise private existing directory", async () => {
  const { client, directory, path } = await fixture()
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  fs.chmodSync(directory, 0o500)
  cleanups.push(() => fs.chmodSync(directory, 0o700))
  expect(client.resolveBridgePath()).toBe(path)
  expect(fs.statSync(directory).mode & 0o777).toBe(0o700)
})

test("exclusive temporary creation refuses a substituted link without touching its target", async () => {
  const { client, root, path } = await fixture()
  const victim = join(root, "victim")
  fs.writeFileSync(victim, "preserve me")
  const original = fs.openSync
  const open = spyOn(fs, "openSync").mockImplementation((entry, flags, ...args) => {
    if (String(entry).startsWith(path + ".") && String(entry).endsWith(".tmp")) fs.symlinkSync(victim, String(entry))
    return original(entry, flags, ...args)
  })
  cleanups.push(() => open.mockRestore())
  expect(client.resolveBridgePath()).not.toBe(path)
  expect(fs.readFileSync(victim, "utf8")).toBe("preserve me")
})

test.skipIf(process.platform === "win32")("a group-writable home with umask 002 uses a private temporary fallback", async () => {
  const { client, data, root } = await fixture()
  fs.chmodSync(root, 0o775)
  const mask = process.umask(0o002)
  try {
    const result = client.resolveBridgePath()
    expect(result.startsWith(data)).toBe(false)
    expect(fs.statSync(dirname(result)).mode & 0o777).toBe(0o700)
    expect(fs.statSync(result).mode & 0o777).toBe(0o600)
  } finally { process.umask(mask) }
})

for (const linked of [false, true]) test(`uses the canonical data location, symlink: ${linked}`, async () => {
  const { client, root, data } = await fixture()
  const target = join(root, "separate-data")
  fs.mkdirSync(target, { mode: 0o700 })
  fs.chmodSync(target, 0o700)
  if (linked) fs.symlinkSync(target, data, "junction")
  else process.env.XDG_DATA_HOME = target
  const result = client.resolveBridgePath()
  expect(result.startsWith(fs.realpathSync(target))).toBe(true)
  expect(result).toBe(fs.realpathSync(result))
})

for (const tampered of ["tampered", embeddedSource.replace("packaged", "tampered")]) test(`rewrites tampered bytes atomically, length: ${tampered.length}`, async () => {
  const { client, root, path } = await fixture()
  expect(client.resolveBridgePath()).toBe(fs.realpathSync(path))
  fs.writeFileSync(path, tampered)
  const { client: next } = await bundledClient(join(root, "second"))
  cleanups.push(() => next.stop())
  expect(next.resolveBridgePath()).toBe(fs.realpathSync(path))
  expect(fs.readFileSync(path, "utf8")).toBe(embeddedSource)
  expect(fs.readdirSync(dirname(path))).toEqual([path.split(/[\\/]/).at(-1)!])
})

for (const temporary of [false, true]) test(`rechecks cached bridge content before reuse, temporary: ${temporary}`, async () => {
  const { client, data } = await fixture()
  if (temporary) fs.writeFileSync(data, "not a directory")
  const bridgePath = () => {
    const { args } = client.mcpEntriesForToolsFile("tools.json")[0]
    return args[args.indexOf("--tools") - 1]
  }
  const first = bridgePath()
  expect(bridgePath()).toBe(first)
  fs.writeFileSync(first, embeddedSource.replace("packaged", "tampered"))
  const next = bridgePath()
  expect(fs.readFileSync(next, "utf8")).toBe(embeddedSource)
  expect(next).toBe(first)
})

test("removes only stale regular bridge files after successful extraction", async () => {
  const { client, root, directory, path } = await fixture()
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const stale = join(directory, "mcp-bridge-old.mjs"), legacy = join(dirname(directory), "mcp-bridge.mjs")
  const legacyJs = join(dirname(directory), "mcp-bridge.js"), unrelated = join(directory, "keep.txt")
  const target = join(root, "target"), link = join(directory, "mcp-bridge-link.mjs"), nested = join(directory, "mcp-bridge-directory.mjs")
  for (const entry of [stale, legacy, legacyJs, unrelated, target]) fs.writeFileSync(entry, "preserve target")
  fs.symlinkSync(target, link); fs.mkdirSync(nested)
  const remove = spyOn(fs, "unlinkSync")
  cleanups.push(() => remove.mockRestore())
  expect(client.resolveBridgePath()).toBe(fs.realpathSync(path))
  for (const entry of [stale, legacy, legacyJs]) expect(fs.existsSync(entry)).toBe(false)
  for (const entry of [unrelated, target, link, nested]) expect(fs.existsSync(entry)).toBe(true)
  expect(fs.lstatSync(link).isSymbolicLink()).toBe(true)
  expect(remove.mock.calls.some(([entry]) => [link, nested, target].includes(String(entry)))).toBe(false)
})

test("cached repairs also remove stale bridge versions after verification", async () => {
  const { client, path, directory } = await fixture()
  client.resolveBridgePath()
  const stale = join(directory, "mcp-bridge-old.mjs")
  fs.writeFileSync(stale, "old")
  fs.writeFileSync(path, embeddedSource.replace("packaged", "tampered"))
  expect(client.resolveBridgePath()).toBe(path)
  expect(fs.readFileSync(path, "utf8")).toBe(embeddedSource)
  expect(fs.existsSync(stale)).toBe(false)
})

test.skipIf(process.platform === "win32")("legacy cleanup refuses an unsafe parent", async () => {
  const { client, directory } = await fixture()
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const legacy = join(dirname(directory), "mcp-bridge.mjs")
  fs.writeFileSync(legacy, "preserve me")
  fs.chmodSync(dirname(directory), 0o775)
  client.resolveBridgePath()
  expect(fs.readFileSync(legacy, "utf8")).toBe("preserve me")
})

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("legacy cleanup requires its own directory owner even under trusted root ancestry", async () => {
  const { client, directory } = await fixture()
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const parent = dirname(directory), legacy = join(parent, "mcp-bridge.mjs")
  fs.writeFileSync(legacy, "preserve me")
  const original = fs.lstatSync
  const inspect = spyOn(fs, "lstatSync").mockImplementation((entry, ...args) => {
    const info = original(entry, ...args)
    return String(entry) === parent ? Object.assign(Object.create(Object.getPrototypeOf(info)), info, { uid: 0 }) : info
  })
  cleanups.push(() => inspect.mockRestore())
  client.resolveBridgePath()
  expect(fs.readFileSync(legacy, "utf8")).toBe("preserve me")
})

test("legacy cleanup never walks up to a missing parent's ancestor", async () => {
  const { client, data } = await fixture()
  fs.mkdirSync(data, { mode: 0o700 })
  const sentinel = join(data, "mcp-bridge.mjs")
  fs.writeFileSync(sentinel, "preserve me")
  const original = fs.mkdirSync
  const create = spyOn(fs, "mkdirSync").mockImplementation((entry, ...args) => {
    if (String(entry).startsWith(join(data, "kiro-acp-ai-provider"))) throw new Error("creation denied")
    return original(entry, ...args)
  })
  cleanups.push(() => create.mockRestore())
  client.resolveBridgePath()
  expect(fs.readFileSync(sentinel, "utf8")).toBe("preserve me")
})

test("legacy cleanup never follows links and never fails extraction", async () => {
  const { client, root, directory } = await fixture()
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const target = join(root, "legacy-target"), legacy = join(dirname(directory), "mcp-bridge.js")
  fs.writeFileSync(target, "preserve me"); fs.symlinkSync(target, legacy)
  const stale = join(directory, "mcp-bridge-old.mjs")
  fs.writeFileSync(stale, "old")
  const unlink = fs.unlinkSync
  const remove = spyOn(fs, "unlinkSync").mockImplementation(entry => {
    if (String(entry) === stale) throw new Error("cleanup denied")
    return unlink(entry)
  })
  cleanups.push(() => remove.mockRestore())
  expect(fs.readFileSync(client.resolveBridgePath(), "utf8")).toBe(embeddedSource)
  expect(fs.lstatSync(legacy).isSymbolicLink()).toBe(true)
  expect(fs.readFileSync(target, "utf8")).toBe("preserve me")
})

test("stopping clears a temporary bridge and a later entry re-extracts", async () => {
  const { client, directory } = await fixture()
  const spawn = spyOn(childProcess, "spawn").mockImplementation(() => {
    const proc = new EventEmitter() as any
    proc.stdin = new PassThrough(); proc.stdout = new PassThrough(); proc.stderr = new PassThrough()
    proc.stdin.on("finish", () => queueMicrotask(() => { proc.emit("exit", 0, null); proc.emit("close", 0, null) }))
    proc.stdin.on("data", (chunk: Buffer) => {
      const request = JSON.parse(chunk.toString())
      proc.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { agentInfo: { name: "kiro-cli", version: "3.10.2" } } }) + "\n")
    })
    return proc
  })
  cleanups.push(() => spawn.mockRestore())
  fs.mkdirSync(directory, { recursive: true })
  fs.chmodSync(directory, 0o777)
  await client.start()
  const first = entryBridgePath(client.mcpEntriesForToolsFile("tools.json")[0])
  await client.stop()
  await client.stop()
  expect(fs.existsSync(first)).toBe(false)
  expect(client.resolvedBridgePath).toBeUndefined()
  expect(client.verifyResolvedBridge).toBeUndefined()
  expect(client.temporaryBridgeDirectory).toBeUndefined()
  expect(client.bridgeVerificationStub).toBeUndefined()
  await client.start()
  const next = entryBridgePath(client.mcpEntriesForToolsFile("tools.json")[0])
  expect(next).not.toBe(first)
  expect(fs.readFileSync(next, "utf8")).toBe(embeddedSource)
})

test.skipIf(process.platform === "win32")("uses the system temp candidate when the environment temp root is unsafe", async () => {
  const { client, root, data } = await fixture()
  const home = join(root, "home"), environmentTemp = join(home, "tmp"), systemTemp = join(root, "system-temp")
  fs.mkdirSync(environmentTemp, { recursive: true })
  fs.mkdirSync(systemTemp, { mode: 0o700 })
  fs.chmodSync(systemTemp, 0o700)
  fs.chmodSync(home, 0o775)
  process.env.XDG_DATA_HOME = join(home, "data")
  const temp = spyOn(os, "tmpdir").mockReturnValue(environmentTemp)
  const original = fs.realpathSync
  const realpath = spyOn(fs, "realpathSync").mockImplementation((entry, ...args) => String(entry) === "/tmp" ? original(systemTemp, ...args) : original(entry, ...args))
  Object.assign(realpath, { native: original.native })
  cleanups.push(() => { temp.mockRestore(); realpath.mockRestore() })
  const result = client.resolveBridgePath()
  expect(result.startsWith(fs.realpathSync(systemTemp))).toBe(true)
  expect(result.startsWith(data)).toBe(false)
  expect(fs.readdirSync(environmentTemp)).toHaveLength(0)
})

test("names every attempted path and failed check when no location passes", async () => {
  const { client, root, directory } = await fixture()
  const environmentTemp = join(root, "environment-temp"), systemTemp = join(root, "system-temp")
  fs.mkdirSync(environmentTemp); fs.mkdirSync(systemTemp)
  const temp = spyOn(os, "tmpdir").mockReturnValue(environmentTemp)
  const original = fs.realpathSync
  const realpath = spyOn(fs, "realpathSync").mockImplementation((entry, ...args) => String(entry) === "/tmp" ? original(systemTemp, ...args) : original(entry, ...args))
  Object.assign(realpath, { native: original.native })
  const inspect = fs.lstatSync
  const lstat = spyOn(fs, "lstatSync").mockImplementation((entry, ...args) => {
    const info = inspect(entry, ...args)
    return Object.assign(Object.create(Object.getPrototypeOf(info)), info, { isDirectory: () => false })
  })
  cleanups.push(() => { temp.mockRestore(); realpath.mockRestore(); lstat.mockRestore() })
  expect(() => client.resolveBridgePath()).toThrow(directory)
  expect(() => client.resolveBridgePath()).toThrow(environmentTemp)
  if (process.platform !== "win32") expect(() => client.resolveBridgePath()).toThrow(systemTemp)
  expect(() => client.resolveBridgePath()).toThrow("not a real directory")
  expect(() => client.resolveBridgePath()).toThrow("chmod go-w <dir>")
  expect(() => client.resolveBridgePath()).toThrow("XDG_DATA_HOME to a private directory")
})

test.skipIf(process.platform === "win32")("extraction failure has one prefix per attempted path and a remedy", async () => {
  const { client, root, directory } = await fixture()
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  fs.chmodSync(directory, 0o777)
  const { environmentTemp, systemTemp } = temporaryRoots(root)
  fs.chmodSync(environmentTemp, 0o777); fs.chmodSync(systemTemp, 0o777)
  let message = ""
  try { client.resolveBridgePath() } catch (error) { message = (error as Error).message }
  expect(message).toStartWith("Could not extract the packaged MCP bridge. ")
  expect(message.split("Could not extract")).toHaveLength(2)
  expect(message).toContain(`${directory}: group- or other-writable directory`)
  expect(message).not.toContain(`${directory}: ${directory}:`)
  expect(message).toContain(environmentTemp)
  expect(message).toContain(systemTemp)
  expect(message).toContain("chmod go-w <dir>")
  expect(message).toContain("XDG_DATA_HOME to a private directory")
})

test("Windows skips ownership and modes but still checks content", async () => {
  const { client, root, directory, path } = await fixture()
  fs.mkdirSync(directory, { recursive: true }); fs.chmodSync(directory, 0o777)
  fs.writeFileSync(path, "tampered"); fs.chmodSync(path, 0o777)
  platformWindows()
  const original = fs.fstatSync
  const fstat = spyOn(fs, "fstatSync").mockImplementation((fd, ...args) => foreign(original(fd, ...args)))
  cleanups.push(() => fstat.mockRestore())
  expect(client.resolveBridgePath()).toBe(fs.realpathSync(path))
  expect(fs.readFileSync(path, "utf8")).toBe(embeddedSource)
  const { client: next } = await bundledClient(join(root, "next"))
  cleanups.push(() => next.stop())
  expect(next.resolveBridgePath()).toBe(fs.realpathSync(path))
})

test("Windows refuses a junction at the private directory", async () => {
  const { client, root, directory } = await fixture()
  const target = join(root, "target")
  fs.mkdirSync(target)
  fs.mkdirSync(dirname(directory), { recursive: true })
  fs.symlinkSync(target, directory, "junction")
  platformWindows()
  expect(dirname(client.resolveBridgePath())).not.toBe(fs.realpathSync(directory))
})

test("Windows refuses a symbolic link at the bridge file", async () => {
  const { client, root, directory, path } = await fixture()
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const target = join(root, "target.mjs")
  fs.writeFileSync(target, embeddedSource)
  fs.symlinkSync(target, path)
  platformWindows()
  expect(client.resolveBridgePath()).not.toBe(path)
})

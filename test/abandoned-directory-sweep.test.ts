import { afterEach, expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import { basename, dirname, join } from "node:path"
import { extractBridge } from "../src/bridge-extraction"
import { createPrivateProcessDirectory } from "../src/private-process-directory"
import { createSessionDirectory } from "../src/session-directory"

const DEAD = "987654321"
const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup() })
function fixture() {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), "abandoned-"))), previous = process.env.XDG_DATA_HOME
  const workspace = join(root, "workspace")
  fs.mkdirSync(workspace)
  process.env.XDG_DATA_HOME = join(root, "data")
  const kill = spyOn(process, "kill").mockImplementation(((pid: number) => {
    if (pid === Number(DEAD)) throw Object.assign(new Error("dead"), { code: "ESRCH" })
    return true
  }) as any)
  cleanups.push(() => {
    kill.mockRestore()
    if (previous === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = previous
    fs.rmSync(root, { recursive: true, force: true })
  })
  return { root, workspace, kill }
}
function move(from: string, to: string) {
  const mode = fs.statSync(from).mode
  fs.chmodSync(from, 0o700); fs.renameSync(from, to); fs.chmodSync(to, mode)
}
function abandon(path: string, tag = (own: string) => own.replace(/-[0-9]+$/, `-${DEAD}`)): string {
  const name = basename(path), split = name.lastIndexOf("-"), kind = /^(.*-)([a-f0-9]{16}-[0-9]+)$/.exec(name.slice(0, split))!
  const abandoned = join(dirname(path), `${kind[1]}${tag(kind[2]!)}${name.slice(split)}`)
  move(path, abandoned)
  return abandoned
}

for (const kind of ["dead", "alive", "other-scope", "non-empty", "untagged", "link", "Windows"]) test.skipIf(process.platform === "win32")(`a new process directory sweeps only provably abandoned ones: ${kind}`, () => {
  const h = fixture(), first = createPrivateProcessDirectory(h.workspace)
  let path = kind === "alive" ? first.directory
    : abandon(first.directory, kind === "other-scope" ? () => `${"0".repeat(16)}-${DEAD}` : undefined)
  if (kind === "non-empty") { fs.chmodSync(path, 0o700); fs.writeFileSync(join(path, "keep"), "keep") }
  if (kind === "untagged") { const old = join(dirname(path), "process-AbCdEf"); move(path, old); path = old }
  if (kind === "link") { const target = join(h.root, "target"); move(path, target); fs.symlinkSync(target, path) }
  if (kind === "Windows") {
    const platform = process.platform
    Object.defineProperty(process, "platform", { value: "win32", configurable: true })
    cleanups.push(() => Object.defineProperty(process, "platform", { value: platform, configurable: true }))
  }
  const second = createPrivateProcessDirectory(h.workspace)
  expect(fs.existsSync(path)).toBe(kind !== "dead")
  expect(fs.readdirSync(second.directory)).toEqual([])
  second.cleanup()
  expect(fs.existsSync(second.directory)).toBe(false)
})

for (const kind of ["dead", "alive", "extra-file", "linked-file", "other-name"]) test.skipIf(process.platform === "win32")(`a new temporary bridge sweeps only provably abandoned ones: ${kind}`, () => {
  const h = fixture(), temporary = join(h.root, "temporary")
  fs.mkdirSync(temporary, { mode: 0o700 })
  fs.writeFileSync(join(h.root, "data"), "not a directory")
  const tmp = spyOn(os, "tmpdir").mockReturnValue(temporary)
  cleanups.push(() => tmp.mockRestore())
  const bytes = Buffer.from("export {}"), source = { bytes, sha256: createHash("sha256").update(bytes).digest("hex"), stub: "" }
  const first = extractBridge(source)
  const directory = kind === "alive" ? dirname(first.path) : abandon(dirname(first.path)), file = join(directory, basename(first.path))
  if (kind === "extra-file") fs.writeFileSync(join(directory, "keep"), "keep")
  if (kind === "linked-file") { fs.renameSync(file, join(h.root, "target")); fs.symlinkSync(join(h.root, "target"), file) }
  if (kind === "other-name") fs.renameSync(file, join(directory, "mcp-bridge-old.mjs"))
  const before = fs.readdirSync(directory)
  const second = extractBridge(source)
  if (kind === "dead") expect(fs.existsSync(directory)).toBe(false)
  else expect(fs.readdirSync(directory)).toEqual(before)
  expect(fs.readFileSync(second.path, "utf8")).toBe("export {}")
  second.cleanup!()
  expect(fs.existsSync(dirname(second.path))).toBe(false)
})

for (const kind of ["dead", "alive", "non-empty"]) test.skipIf(process.platform === "win32")(`a new temporary session directory sweeps only provably abandoned ones: ${kind}`, () => {
  const h = fixture(), temporary = join(h.root, "temporary")
  fs.mkdirSync(temporary, { mode: 0o700 })
  fs.writeFileSync(join(h.root, "data"), "not a directory")
  const tmp = spyOn(os, "tmpdir").mockReturnValue(temporary)
  cleanups.push(() => tmp.mockRestore())
  const first = createSessionDirectory(h.workspace)
  expect(first.temporary).toBe(true)
  const path = kind === "alive" ? first.directory : abandon(first.directory)
  if (kind === "non-empty") fs.writeFileSync(join(path, "keep"), "keep")
  const second = createSessionDirectory(h.workspace)
  expect(fs.existsSync(path)).toBe(kind !== "dead")
  expect(second.directory).not.toBe(path)
  second.cleanup()
  expect(fs.existsSync(second.directory)).toBe(false)
})

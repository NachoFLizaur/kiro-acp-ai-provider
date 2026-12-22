import { afterEach, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import { basename, dirname, join } from "node:path"
import { ACPClient } from "../src/acp-client"

const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup() })
const posix = test.skipIf(process.platform === "win32"), uid = process.getuid?.()
function fixture() {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), "tools-directory-"))), previous = process.env.XDG_DATA_HOME
  const temporary = join(root, "temporary"), workspace = join(root, "workspace"), outside = join(root, "outside")
  for (const path of [temporary, workspace, outside]) fs.mkdirSync(path, { mode: 0o700 })
  process.env.XDG_DATA_HOME = join(root, "data")
  const tmp = spyOn(os, "tmpdir").mockReturnValue(temporary)
  cleanups.push(() => {
    tmp.mockRestore()
    if (previous === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = previous
    fs.rmSync(root, { recursive: true, force: true })
  })
  const client = new ACPClient({ cwd: workspace, agent: "code" })
  const directories = () => {
    const paths = [client.createSessionToolsFilePath("session"), client.getOrCreateToolsFilePath()].map(path => dirname(path))
    expect(paths[0]).toBe(paths[1]!)
    return paths[0]!
  }
  return { root, temporary, workspace, outside, tmp, directories, fallback: join(root, "data", "kiro-acp-ai-provider", "tools") }
}
function owned(target: string, owner: number) {
  const patch = (original: any) => (path: fs.PathLike, ...args: any[]) => {
    const info = original(path, ...args)
    return String(path) === target ? Object.assign(Object.create(Object.getPrototypeOf(info)), info, { uid: owner }) : info
  }
  for (const name of ["statSync", "lstatSync"] as const) {
    const patched = patch(fs[name]), spy = spyOn(fs, name).mockImplementation(patched as any)
    cleanups.push(() => spy.mockRestore())
  }
}

test("a private temporary root holds one private tools directory", () => {
  const h = fixture()
  expect(h.directories()).toBe(join(h.temporary, "kiro-acp"))
  if (process.platform !== "win32") expect(fs.statSync(join(h.temporary, "kiro-acp")).mode & 0o777).toBe(0o700)
})

for (const kind of ["sticky", "root-owned"]) test.skipIf(process.platform === "win32" || (uid === 0 && kind === "root-owned"))(`a shared temporary root gets a directory of its own for this user: ${kind}`, () => {
  const h = fixture()
  if (kind === "sticky") fs.chmodSync(h.temporary, 0o1777)
  else owned(h.temporary, 0)
  expect(basename(h.directories())).toBe(`kiro-acp-${uid}`)
})

for (const shared of [false, true]) posix(`a planted link is never used as the tools directory, shared root: ${shared}`, () => {
  const h = fixture()
  if (shared) fs.chmodSync(h.temporary, 0o1777)
  fs.symlinkSync(h.outside, join(h.temporary, shared ? `kiro-acp-${uid}` : "kiro-acp"))
  expect(h.directories()).toBe(h.fallback)
  expect(fs.readdirSync(h.outside)).toEqual([])
})

for (const kind of ["foreign", "writable-root"]) posix(`an unsafe temporary location falls back to the data directory: ${kind}`, () => {
  const h = fixture()
  if (kind === "writable-root") fs.chmodSync(h.temporary, 0o775)
  else { fs.mkdirSync(join(h.temporary, "kiro-acp"), { mode: 0o700 }); owned(join(h.temporary, "kiro-acp"), uid! + 1) }
  expect(h.directories()).toBe(h.fallback)
  expect(fs.statSync(h.fallback).mode & 0o777).toBe(0o700)
})

test("an aliased temporary root still gives one spelling of the path", () => {
  const h = fixture(), alias = join(h.root, "alias")
  const before = h.directories()
  fs.symlinkSync(h.temporary, alias, "junction")
  h.tmp.mockReturnValue(alias)
  expect(h.directories()).toBe(before)
})

for (const linked of [false, true]) test(`the tools directory is never placed under the workspace's Kiro configuration, linked: ${linked}`, () => {
  const h = fixture(), config = join(h.workspace, ".kiro")
  if (linked) fs.symlinkSync(h.outside, config, "junction"); else fs.mkdirSync(config)
  h.tmp.mockReturnValue(config)
  expect(h.directories()).toBe(h.fallback)
  process.env.XDG_DATA_HOME = join(config, "data")
  const client = new ACPClient({ cwd: h.workspace, agent: "code" })
  expect(() => client.createSessionToolsFilePath("session")).toThrow("XDG_DATA_HOME")
  expect(fs.readdirSync(config)).toEqual([])
})

import { afterEach, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createSessionDirectory } from "../src/session-directory"

const cleanups: Array<() => void> = []
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup() })
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "session-directory-"))), data = join(root, "data"), workspace = join(root, "workspace")
  mkdirSync(workspace); const previous = process.env.XDG_DATA_HOME; process.env.XDG_DATA_HOME = data
  cleanups.push(() => { if (previous === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = previous; rmSync(root, { recursive: true, force: true }) })
  const parent = join(data, "kiro-acp-ai-provider", "cwd")
  const path = join(parent, createHash("sha256").update(realpathSync(workspace)).digest("hex"))
  return { root, data, workspace, parent, path }
}

for (const kind of ["file", "link", "non-empty", "mode"]) test(`existing ${kind} session paths fail closed instead of falling back`, () => {
  const h = fixture(); mkdirSync(h.parent, { recursive: true, mode: 0o700 })
  if (kind === "file") writeFileSync(h.path, "keep")
  if (kind === "link") symlinkSync(h.workspace, h.path)
  if (kind === "non-empty") { mkdirSync(h.path, { mode: 0o700 }); writeFileSync(join(h.path, "keep"), "keep") }
  if (kind === "mode") mkdirSync(h.path, { mode: 0o755 })
  expect(() => createSessionDirectory(h.workspace)).toThrow("Private session cwd")
  expect(() => createSessionDirectory(h.workspace)).toThrow(h.path)
  expect(existsSync(h.path)).toBe(true)
})

test("an untrusted data-directory chain falls back without repairing it", () => {
  const h = fixture(); mkdirSync(h.data, { mode: 0o777 }); chmodSync(h.data, 0o777)
  const session = createSessionDirectory(h.workspace)
  try { expect(session.temporary).toBe(true); expect(session.directory.startsWith(h.data + "/")).toBe(false); expect(readdirSync(h.data)).toEqual([]) }
  finally { session.cleanup() }
})

test("a byte-identical empty replacement session directory still fails identity verification", () => {
  const h = fixture(), session = createSessionDirectory(h.workspace)
  fs.renameSync(session.directory, session.directory + "-saved"); mkdirSync(session.directory, { mode: 0o700 })
  expect(() => session.verify()).toThrow("directory replaced")
})

test("session verification rechecks ancestors, not only the leaf", () => {
  const h = fixture(), session = createSessionDirectory(h.workspace)
  chmodSync(h.data, 0o777)
  try { expect(() => session.verify()).toThrow("writable") } finally { chmodSync(h.data, 0o700) }
})

test("temporary cleanup retains a directory whose private mode changed", () => {
  const h = fixture(); mkdirSync(h.data, { mode: 0o777 }); chmodSync(h.data, 0o777)
  const session = createSessionDirectory(h.workspace); expect(session.temporary).toBe(true)
  chmodSync(session.directory, 0o755)
  try { session.cleanup(); expect(existsSync(session.directory)).toBe(true) }
  finally { if (existsSync(session.directory)) { chmodSync(session.directory, 0o700); session.cleanup() } }
})

test("a transient ENOENT after parent verification retries the preferred stable session directory", () => {
  const h = fixture(), original = fs.mkdirSync
  let failed = false
  const mkdir = spyOn(fs, "mkdirSync").mockImplementation(((path: fs.PathLike, options: any) => {
    if (path === h.path && !failed) { failed = true; throw Object.assign(new Error("sibling removed parent"), { code: "ENOENT" }) }
    return original(path, options)
  }) as typeof fs.mkdirSync)
  let session: ReturnType<typeof createSessionDirectory> | undefined
  try {
    session = createSessionDirectory(h.workspace)
    expect(failed).toBe(true)
    expect(session.temporary).toBe(false)
    expect(session.directory).toBe(h.path)
  } finally { mkdir.mockRestore(); session?.cleanup() }
})

test("Windows keeps empty/type/link checks without POSIX ownership checks", () => {
  const h = fixture(), platform = process.platform
  Object.defineProperty(process, "platform", { value: "win32", configurable: true })
  try {
    const session = createSessionDirectory(h.workspace)
    session.verify(); writeFileSync(join(session.directory, "unexpected"), "keep")
    expect(() => session.verify()).toThrow("not empty")
  } finally { Object.defineProperty(process, "platform", { value: platform, configurable: true }) }
})

for (const target of ["parent", "directory", "file"]) test(`a concurrent ${target} creation is rechecked without losing stable identity`, () => {
  const h = fixture(), original = fs.mkdirSync
  let raced = false
  let session: ReturnType<typeof createSessionDirectory> | undefined
  const mkdir = spyOn(fs, "mkdirSync").mockImplementation(((path: fs.PathLike, options: any) => {
    if (!raced && path === (target === "parent" ? h.parent : h.path)) {
      raced = true
      if (target === "file") writeFileSync(h.path, "keep")
      else original(path, { mode: 0o700 })
      throw Object.assign(new Error("created concurrently"), { code: "EEXIST" })
    }
    return original(path, options)
  }) as typeof fs.mkdirSync)
  try {
    if (target === "file") expect(() => createSessionDirectory(h.workspace)).toThrow("Private session cwd")
    else {
      session = createSessionDirectory(h.workspace)
      expect(session.temporary).toBe(false)
      expect(session.directory).toBe(realpathSync(h.path))
    }
    expect(raced).toBe(true)
  } finally { session?.cleanup(); mkdir.mockRestore() }
})

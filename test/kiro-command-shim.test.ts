import { afterEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { kiroCliIdentity } from "../src/engine-selection"
import { resolveKiroExecutable } from "../src/kiro-command"

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }) })
function fixture() {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "kiro-shim-"))), workspace = join(root, "workspace")
  roots.push(root)
  for (const name of ["bin", "shims", "workspace"]) fs.mkdirSync(join(root, name))
  const manager = join(root, "bin", "manager")
  fs.writeFileSync(manager, '#!/bin/sh\nbasename "$0"\n', { mode: 0o755 })
  const shim = join(root, "shims", "kiro-cli")
  fs.symlinkSync(manager, shim)
  return { root, workspace, manager, shim, env: { PATH: [join(root, "shims"), "/usr/bin", "/bin"].join(delimiter) } }
}

test.skipIf(process.platform === "win32")("a shim that dispatches on its own name starts as kiro-cli", () => {
  const h = fixture()
  const path = resolveKiroExecutable(h.env, h.workspace)
  expect(path).toBe(h.shim)
  expect(spawnSync(path, [], { env: h.env, encoding: "utf8" }).stdout.trim()).toBe("kiro-cli")
})

test.skipIf(process.platform === "win32")("the returned directory is canonical", () => {
  const h = fixture(), alias = join(h.root, "alias")
  fs.symlinkSync(join(h.root, "shims"), alias)
  expect(resolveKiroExecutable({ PATH: alias }, h.workspace)).toBe(h.shim)
})

test.skipIf(process.platform === "win32")("a link into the current directory or to a non-executable is still refused", () => {
  const h = fixture()
  fs.unlinkSync(h.shim)
  const planted = join(h.workspace, "kiro-cli")
  fs.writeFileSync(planted, "#!/bin/sh\n", { mode: 0o755 })
  fs.symlinkSync(planted, h.shim)
  expect(() => resolveKiroExecutable({ PATH: join(h.root, "shims") }, h.workspace)).toThrow("absolute PATH")
  fs.unlinkSync(h.shim)
  fs.chmodSync(h.manager, 0o644)
  fs.symlinkSync(h.manager, h.shim)
  expect(() => resolveKiroExecutable({ PATH: join(h.root, "shims") }, h.workspace)).toThrow("absolute PATH")
})

test.skipIf(process.platform === "win32")("replacing the binary behind a shim changes the compatibility identity", () => {
  const h = fixture(), options = { cwd: h.workspace, env: h.env }
  const before = kiroCliIdentity(options)
  expect(before).toBeDefined()
  fs.writeFileSync(h.manager, "#!/bin/sh\necho updated\n")
  expect(kiroCliIdentity(options)).not.toBe(before)
})

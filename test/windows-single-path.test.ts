import { afterEach, expect, test } from "bun:test"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { kiroLaunch, resolveKiroExecutable } from "../src/kiro-command"

const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup() })

test("Windows passes on only the PATH that the executable lookup used", () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "windows-path-"))), platform = process.platform
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }))
  Object.defineProperty(process, "platform", { value: "win32", configurable: true })
  cleanups.push(() => Object.defineProperty(process, "platform", { value: platform, configurable: true }))
  for (const name of ["inherited", "option", "workspace"]) fs.mkdirSync(join(root, name))
  for (const name of ["inherited", "option"]) fs.writeFileSync(join(root, name, "kiro-cli.exe"), "")
  const env = { PATH: join(root, "inherited"), OTHER: "kept", Path: join(root, "option") }
  const executable = resolveKiroExecutable(env, join(root, "workspace"))
  expect(executable).toBe(join(root, "option", "kiro-cli.exe"))
  const launched = kiroLaunch(executable, env).env
  expect(Object.entries(launched).filter(([key]) => key.toLowerCase() === "path")).toEqual([["PATH", join(root, "option")]])
  expect(launched.OTHER).toBe("kept")
  expect(kiroLaunch(executable, { OTHER: "kept" }).env).not.toHaveProperty("PATH")
})

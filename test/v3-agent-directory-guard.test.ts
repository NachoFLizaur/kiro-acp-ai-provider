import { afterEach, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { writeAgentConfig, writeV3AgentConfig } from "../src/agent-config"
import { failureFixture } from "./failure-fixtures"

const cleanup: Array<() => void> = []
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn() })
function directory() { const dir = fs.mkdtempSync(join(tmpdir(), "agent-guard-")); cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true })); return dir }

test("public/v2 agent writes retain support for symlinked Kiro directories", () => {
  const cwd = directory(), target = directory()
  fs.symlinkSync(target, join(cwd, ".kiro"))
  writeAgentConfig(cwd, "code", {}, "owned")
  expect(fs.existsSync(join(target, "agents", "code-owned.json"))).toBe(true)
})

test("v2 startup and shutdown follow the supported Kiro directory symlink", async () => {
  const h = failureFixture(), target = directory()
  fs.symlinkSync(target, join(h.cwd, ".kiro"))
  try {
    await h.client.start()
    const path = join(target, "agents", `${h.client.getAgentName()}.json`)
    expect(fs.existsSync(path)).toBe(true)
    await h.client.stop()
    expect(fs.existsSync(path)).toBe(false)
  } finally { await h.dispose() }
})

test("the v3 pre-mkdir guard prevents creating directories through a symlink", () => {
  const cwd = directory(), target = directory()
  fs.symlinkSync(target, join(cwd, ".kiro"))
  expect(() => writeV3AgentConfig(cwd, "code", {}, "owned")).toThrow()
  expect(fs.existsSync(join(target, "agents"))).toBe(false)
})

test("the v3 post-mkdir guard catches a directory swapped before writing", () => {
  const cwd = directory(), target = directory(), agents = join(cwd, ".kiro", "agents")
  const original = fs.mkdirSync
  let swapped = false
  const mkdir = spyOn(fs, "mkdirSync").mockImplementation(((path: fs.PathLike, options: fs.MakeDirectoryOptions) => {
    const result = original(path, options)
    if (path === agents && !swapped) { swapped = true; fs.renameSync(agents, `${agents}-old`); fs.symlinkSync(target, agents) }
    return result
  }) as typeof fs.mkdirSync)
  cleanup.push(() => mkdir.mockRestore())
  expect(() => writeV3AgentConfig(cwd, "code", {}, "owned")).toThrow()
  expect(swapped).toBe(true)
  expect(fs.existsSync(join(target, "code-owned.json"))).toBe(false)
})

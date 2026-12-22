import { expect, test } from "bun:test"
import { chmodSync, existsSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { listModels } from "../src/kiro-models"
import { v3Harness } from "./v3-fixtures"
import { createPrivateProcessDirectory } from "../src/private-process-directory"

test("v3 launches in a fresh empty read-only process cwd and isolates session cwd", async () => {
  const h = v3Harness()
  writeFileSync(join(h.cwd, "canary"), "unchanged")
  const before = readdirSync(h.cwd)
  try {
    await h.client.start()
    await h.client.createSession()
    const options = h.spawn.mock.calls[0]![2] as any, path = options.cwd
    expect(path).not.toBe(h.cwd)
    expect(path.startsWith(h.cwd + "/")).toBe(false)
    expect(readdirSync(path)).toEqual([])
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o555)
    expect(h.processes[0]!.argv).toEqual(["acp", "--agent-engine", "v3", "--workspace-trust", "untrusted"])
    expect(options.env.KIRO_AGENT_CONFIG_DIR).toBe(process.env.KIRO_AGENT_CONFIG_DIR)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/new").every(m => m.params.cwd !== h.cwd)).toBe(true)
    expect(readdirSync(h.cwd)).toEqual(before)
    expect(readFileSync(join(h.cwd, "canary"), "utf8")).toBe("unchanged")
    await h.client.stop()
    expect(existsSync(path)).toBe(false)
    await h.client.start()
    const next = (h.spawn.mock.calls[1]![2] as any).cwd
    expect(next).not.toBe(path)
    h.processes[1]!.exit(1)
    expect(existsSync(next)).toBe(false)
    await h.client.start()
    expect((h.spawn.mock.calls[2]![2] as any).cwd).not.toBe(next)
  } finally { await h.dispose() }
})

test("a data home inside the workspace is excluded and cleanup preserves unexpected content", async () => {
  const h = v3Harness(), previous = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = join(h.cwd, "data")
  let owned: ReturnType<typeof createPrivateProcessDirectory> | undefined
  try {
    owned = createPrivateProcessDirectory(h.cwd)
    expect(owned.directory.startsWith(h.cwd + "/")).toBe(false)
    expect(readdirSync(h.cwd)).toEqual([])
    chmodSync(owned.directory, 0o700)
    writeFileSync(join(owned.directory, "unexpected"), "keep")
    owned.cleanup()
    expect(readFileSync(join(owned.directory, "unexpected"), "utf8")).toBe("keep")
    unlinkSync(join(owned.directory, "unexpected"))
    owned.cleanup()
    expect(existsSync(owned.directory)).toBe(false)
  } finally {
    if (previous === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = previous
    owned?.cleanup()
    await h.dispose()
  }
})

test("a spawn failure removes its private cwd without waiting for a later stop", async () => {
  const h = v3Harness()
  h.handle((message, proc) => {
    if (message.method !== "initialize") return false
    queueMicrotask(() => proc.emit("error", new Error("spawn failed")))
    return true
  })
  try {
    await expect(h.client.start()).rejects.toThrow()
    expect(existsSync((h.spawn.mock.calls[0]![2] as any).cwd)).toBe(false)
    expect(readdirSync(h.cwd)).toEqual([])
  } finally { await h.dispose() }
})

test("v3 catalogue discovery uses private process and session cwds and cleans up", async () => {
  const h = v3Harness()
  try {
    expect((await listModels({ cwd: h.cwd, engine: "v3" })).length).toBeGreaterThan(0)
    const path = (h.spawn.mock.calls[0]![2] as any).cwd
    expect(path).not.toBe(h.cwd)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/new").every(m => m.params.cwd !== path && m.params.cwd !== h.cwd)).toBe(true)
    // The process ends in the background.
    while (existsSync(path)) await new Promise(setImmediate)
    expect(readdirSync(h.cwd)).toEqual([])
  } finally { await h.dispose() }
})

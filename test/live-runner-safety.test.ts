import { expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as runner from "../scripts/live/run"
import { buildEnvironment, cleanupScratch, snapshotConfiguration } from "../scripts/live/safety"
import { getSessionFilePath, persistSession } from "../src/session-storage"

test("the runner has no credential-copy path or HOME override", () => {
  const source = readFileSync(new URL("../scripts/live/run.ts", import.meta.url), "utf8")
  expect(Reflect.get(runner, "copyLogin")).toBeUndefined()
  expect(source).not.toContain("copyFileSync")
  expect(source).not.toMatch(/HOME:\s*home|USERPROFILE:\s*home/)
})

test("live guidance warns that the real HOME loads global Kiro configuration", () => {
  const readme = readFileSync(new URL("../scripts/live/README.md", import.meta.url), "utf8").replace(/\s+/g, " ")
  expect(readme).toContain("Because HOME is unchanged, Kiro also loads your global settings, agents and steering.")
  expect(readme).toContain("They can affect prompts and results; scratch SDK directories are not a sandbox for CLI configuration.")
})


test("SDK storage is isolated without changing the real login environment", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-env-"))
  const old = process.env.XDG_DATA_HOME
  try {
    const env = buildEnvironment(root, "/fake/kiro-cli", { HOME: "/real/home", USERPROFILE: "/real/profile", XDG_DATA_HOME: "/real/data", PATH: "/fake/bin" })
    expect(env.HOME).toBe("/real/home")
    expect(env.USERPROFILE).toBe("/real/profile")
    expect(env.KIRO_LIVE_AUTH_XDG_DATA_HOME).toBe("/real/data")
    process.env.XDG_DATA_HOME = env.XDG_DATA_HOME
    persistSession(root, "session", "affinity")
    expect(getSessionFilePath(root, "affinity").startsWith(join(root, "data"))).toBe(true)
    expect(existsSync(getSessionFilePath(root, "affinity"))).toBe(true)
  } finally {
    if (old === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = old
    rmSync(root, { recursive: true, force: true })
  }
})

test("scratch cleanup ignores other names, files, live owners and symlink targets", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-cleanup-"))
  try {
    for (const name of ["kiro-live-stale", "unrelated", "kiro-live-active"]) mkdirSync(join(root, name))
    writeFileSync(join(root, "kiro-live-active", "owner.pid"), String(process.pid))
    writeFileSync(join(root, "unrelated", "keep"), "keep")
    writeFileSync(join(root, "kiro-live-file"), "keep")
    symlinkSync(join(root, "unrelated"), join(root, "kiro-live-link"))
    symlinkSync(join(root, "unrelated"), join(root, "kiro-live-stale", "nested"))
    cleanupScratch(root)
    expect(existsSync(join(root, "kiro-live-stale"))).toBe(false)
    for (const name of ["unrelated", "kiro-live-active", "kiro-live-link", "kiro-live-file"]) expect(existsSync(join(root, name))).toBe(true)
    expect(readFileSync(join(root, "unrelated", "keep"), "utf8")).toBe("keep")
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("configuration hashes detect real changes without following agent symlinks", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-hashes-"))
  try {
    const settings = join(root, ".kiro", "settings"), agents = join(root, ".kiro", "agents")
    mkdirSync(settings, { recursive: true }); mkdirSync(agents)
    writeFileSync(join(settings, "settings.json"), "{}")
    writeFileSync(join(root, "outside"), "one")
    symlinkSync(join(root, "outside"), join(agents, "linked.json"))
    const before = snapshotConfiguration(root)
    writeFileSync(join(root, "outside"), "two")
    expect(snapshotConfiguration(root)).toBe(before)
    writeFileSync(join(settings, "settings.json"), "{\"changed\":true}")
    expect(snapshotConfiguration(root)).not.toBe(before)
    const after = snapshotConfiguration(root)
    writeFileSync(join(agents, "agent.json"), "{}")
    expect(snapshotConfiguration(root)).not.toBe(after)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

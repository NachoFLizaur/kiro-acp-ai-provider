import { expect, spyOn, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { buildEnvironment, cleanupScratch, createScratch, runPreflight, snapshotConfiguration } from "../scripts/live/safety"
import { commandAllowed, rejection, stripInline } from "../scripts/live/guard"
import { parse } from "../scripts/live/run"

test("the runner defaults to an omitted engine, with validated explicit overrides", () => {
  expect(parse([]).engine).toBeUndefined()
  expect(parse(["--engine", "v2"]).engine).toBe("v2")
  expect(parse(["--engine", "v3"]).engine).toBe("v3")
  expect(parse(["--max-prompts", "0"]).maxPrompts).toBe(0)
  for (const args of [["--engine", "v4"], ["--engine"], ["--only", "agent-deleted"], ["--max-prompts", "-1"], ["--timeout-seconds", "0"], ["--wat"]]) expect(() => parse(args)).toThrow()
})

test("login isolation keeps HOME/original XDG while removing debug/profile overrides", () => {
  const env = buildEnvironment("/scratch", "/real/kiro-cli", {
    HOME: "/account",
    USERPROFILE: "/profile",
    PATH: "/bin",
    XDG_DATA_HOME: "/login-data",
    KIRO_AGENT_CONFIG_DIR: "/foreign",
    KIRO_ACP_DEBUG_FILE: "/raw-wire",
    KIRO_LIVE_AUTHENTICATED: "1"
  })
  expect(env.HOME).toBe("/account"); expect(env.USERPROFILE).toBe("/profile")
  expect(env.XDG_DATA_HOME).toBe("/scratch/data"); expect(env.KIRO_LIVE_AUTH_XDG_DATA_HOME).toBe("/login-data")
  expect(env.KIRO_LIVE_AUTH_XDG_CONFIG_HOME).toBe("/account/.config")
  for (const key of ["KIRO_AGENT_CONFIG_DIR", "KIRO_ACP_DEBUG_FILE", "KIRO_LIVE_AUTHENTICATED"]) expect(env[key]).toBeUndefined()
})

test("the guard allows only protocol/login-status/version and classifies the two rejections", () => {
  for (const args of [["acp", "--agent-engine", "v3"], ["whoami", "--format", "json"], ["--version"]]) expect(commandAllowed(args)).toBe(true)
  for (const args of [["settings"], ["login"], ["logout"], ["update"], ["acp", "--login-now"], ["chat"]]) expect(commandAllowed(args)).toBe(false)
  expect(rejection(["acp", "--agent-engine", "v3", "--workspace-trust", "untrusted"], "reject-trust")).toBe("error: unexpected argument '--workspace-trust' found")
  expect(rejection(["acp", "--agent-engine", "v2"], "reject-v2")).toContain("invalid value 'v2'")
  expect(rejection(["acp", "--agent-engine", "v3"], "reject-v2")).toBeUndefined()
  expect(rejection(["whoami"], "reject-trust")).toBeUndefined()
})

test("the inline-dropping wrapper preserves every other request byte value", () => {
  for (const method of ["session/new", "session/load"]) {
    const before = {
      jsonrpc: "2.0",
      id: 7,
      method,
      params: { cwd: "/work", sessionId: "id", mcpServers: [], _meta: { host: "kept", kiro: { customAgents: [{ id: "own" }], modeId: "own", requireExisting: true } } }
    }
    const after = JSON.parse(stripInline(JSON.stringify(before)))
    expect(after.params._meta.kiro.customAgents).toBeUndefined()
    after.params._meta.kiro.customAgents = before.params._meta.kiro.customAgents
    expect(after).toEqual(before)
  }
  expect(JSON.parse(stripInline('{"method":"initialize","params":{"protocolVersion":1}}'))).toEqual({ method: "initialize", params: { protocolVersion: 1 } })
})

test("scratch publication has private modes and conservative dead-owner cleanup", () => {
  const root = mkdtempSync(join(tmpdir(), "live-safety-"))
  try {
    const active = createScratch(root)
    expect(statSync(active).mode & 0o777).toBe(0o700)
    expect(statSync(join(active, "owner.pid")).mode & 0o777).toBe(0o600)
    expect(readFileSync(join(active, "owner.pid"), "utf8")).toBe(String(process.pid))
    for (const name of ["kiro-live-dead", "kiro-live-unknown", "kiro-live-invalid", ".kiro-live-unpublished", "outside"]) mkdirSync(join(root, name))
    writeFileSync(join(root, "kiro-live-dead/owner.pid"), "2147483647")
    writeFileSync(join(root, "kiro-live-invalid/owner.pid"), "not-a-pid")
    writeFileSync(join(root, "outside/keep"), "keep")
    symlinkSync(join(root, "outside"), join(root, "kiro-live-link"))
    symlinkSync(join(root, "outside"), join(root, "kiro-live-dead/nested"))
    const kill = spyOn(process, "kill").mockImplementation((pid) => { if (pid === process.pid) return true; throw Object.assign(new Error("dead"), { code: "ESRCH" }) })
    try { cleanupScratch(root) } finally { kill.mockRestore() }
    expect(existsSync(join(root, "kiro-live-dead"))).toBe(false)
    for (const path of [active, ...["kiro-live-unknown", "kiro-live-invalid", ".kiro-live-unpublished", "kiro-live-link", "outside/keep"].map(name => join(root, name))])
      expect(existsSync(path)).toBe(true)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("configuration hashing detects bytes but never follows agent symlinks", () => {
  const root = mkdtempSync(join(tmpdir(), "live-hashes-"))
  try {
    mkdirSync(join(root, ".kiro/settings"), { recursive: true }); mkdirSync(join(root, ".kiro/agents"))
    writeFileSync(join(root, ".kiro/settings/settings.json"), "{}")
    writeFileSync(join(root, "outside"), "one"); symlinkSync(join(root, "outside"), join(root, ".kiro/agents/linked.json"))
    const before = snapshotConfiguration(root); writeFileSync(join(root, "outside"), "two"); expect(snapshotConfiguration(root)).toBe(before)
    writeFileSync(join(root, ".kiro/settings/settings.json"), '{"changed":true}'); expect(snapshotConfiguration(root)).not.toBe(before)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("cancelled login preparation cannot continue into worker work", async () => {
  const abort = new AbortController(); let finish!: () => void, continued = false
  const prepared = new Promise<void>(resolve => { finish = resolve })
  let ended = false
  const result = runPreflight(() => prepared, abort.signal).then(() => { continued = true }).finally(() => { ended = true })
  abort.abort(new Error("interrupted")); await Bun.sleep(20); expect(ended).toBe(false)
  finish(); await expect(result).rejects.toThrow("interrupted"); expect(continued).toBe(false)
  let started = false
  await expect(runPreflight(async () => { started = true }, abort.signal)).rejects.toThrow()
  expect(started).toBe(false)
})

test("a login check that never settles is waited for only up to the limit", async () => {
  const abort = new AbortController(), start = Date.now(), result = runPreflight(() => new Promise<void>(() => {}), abort.signal, 200)
  abort.abort(new Error("interrupted")); await expect(result).rejects.toThrow("interrupted")
  expect(Date.now() - start).toBeGreaterThanOrEqual(190)
})

for (const args of [[], ["--engine", "v2"], ["--engine", "v3"], ["--only", "cross-engine,wrapper-fallback", "--max-prompts", "0"]])
  test(`dry run is side-effect-free: ${args.join(" ") || "default"}`, () => {
    const root = mkdtempSync(join(tmpdir(), "live-dry-"))
    try {
      const report = join(root, "report.json")
      const result = spawnSync(process.execPath, ["scripts/live/run.ts", ...args, "--report", report, "--dry-run"], {
        cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8", timeout: 10000,
        env: { ...process.env, HOME: root, TMPDIR: root, KIRO_LIVE_WORKER: "1", KIRO_LIVE_ROOT: "/must-not-use", KIRO_LIVE_AUTHENTICATED: "0", PATH: root, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "" },
      })
      expect(result.status).toBe(0); expect(result.stderr).toBe("")
      expect(result.stdout).toContain("No SDK import, build, credentials, scratch cleanup or Kiro invocation")
      if (!args.includes("--engine")) expect(result.stdout).toContain("default (no engine option")
      expect(readdirSync(root)).toEqual([])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

import { afterEach, expect, spyOn, test } from "bun:test"
import * as cp from "node:child_process"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { generateToollessAgentConfig } from "../src/agent-config"
import { failureFixture } from "./failure-fixtures"

const NAME = "opencode-deadbeef"
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
function oldProfile(cwd: string) {
  const agents = join(cwd, ".kiro", "agents"), path = join(agents, `${NAME}.json`)
  fs.mkdirSync(agents, { recursive: true })
  fs.writeFileSync(path, JSON.stringify(generateToollessAgentConfig({ name: NAME })))
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
  fs.utimesSync(path, old, old)
  return path
}

test("start does not wait for the process listing", async () => {
  const h = failureFixture()
  cleanups.push(() => h.dispose())
  const path = oldProfile(h.cwd), listed = Promise.withResolvers<(error: Error | null, output: string) => void>()
  const exec = spyOn(cp, "execFile").mockImplementation(((...args: any[]) => { listed.resolve(args[3]); return { unref() {} } }) as any)
  cleanups.push(() => exec.mockRestore())
  await h.client.start()
  expect(h.client.isRunning()).toBe(true)
  expect(fs.existsSync(path)).toBe(true)
  ;(await listed.promise)(new Error("no process listing"), "")
})

for (const runtime of ["node", "bun"]) test.skipIf(process.platform === "win32" || !Bun.which(runtime))(`a ${runtime} host exits at once while the cleanup is still running`, async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "cleanup-exit-"))), workspace = join(root, "workspace")
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(workspace)
  oldProfile(workspace)
  const build = await Bun.build({ entrypoints: [join(import.meta.dir, "../src/legacy-agent-cleanup.ts")], target: "node", outdir: root, naming: "cleanup.mjs" })
  expect(build.success).toBe(true)
  const host = join(root, "host.mjs")
  fs.writeFileSync(host, `
    import { createRequire, syncBuiltinESMExports } from "node:module"
    const cp = createRequire(import.meta.url)("node:child_process"), run = cp.execFile
    cp.execFile = (file, args, options, callback) => { console.log("listing"); return run("/bin/sleep", ["8"], options, callback) }
    syncBuiltinESMExports()
    const { cleanupLegacyAgentConfigs } = await import("./cleanup.mjs")
    void cleanupLegacyAgentConfigs(${JSON.stringify(workspace)})
  `)
  const started = performance.now()
  const result = cp.spawnSync(Bun.which(runtime)!, [host], { encoding: "utf8", timeout: 10_000, env: { ...process.env, XDG_DATA_HOME: join(root, "data") } })
  expect(result.stderr).toBe("")
  expect(result.stdout).toBe("listing\n")
  expect(performance.now() - started).toBeLessThan(4000)
}, 15_000)

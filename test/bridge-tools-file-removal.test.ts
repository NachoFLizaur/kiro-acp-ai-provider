import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const cleanups: Array<() => unknown> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

const watchers = {
  silent: "() => ({ close() {} })",
  throwing: "() => { throw new Error('too many watches') }",
  late: "path => { fs.unlinkSync(path); throw Object.assign(new Error('gone'), { code: 'ENOENT' }) }",
}

async function bridge(watcher: keyof typeof watchers, flags: object, setup = "") {
  const cwd = mkdtempSync(join(tmpdir(), "bridge-removal-")), path = join(cwd, "tools.json"), preload = join(cwd, "preload.cjs")
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true }))
  const write = (name: string) => {
    writeFileSync(`${path}.next`, JSON.stringify({ tools: [{ name, description: "", inputSchema: {} }], cwd, ...flags }))
    renameSync(`${path}.next`, path)
  }
  write("first")
  writeFileSync(preload, `const fs = require("node:fs"); fs.watch = ${watchers[watcher]};${setup}`)
  const proc = Bun.spawn([process.execPath, "--preload", preload, join(import.meta.dir, "../src/mcp-bridge.ts"), "--tools", path], {
    stdin: "pipe", stdout: "pipe", stderr: "ignore",
  })
  cleanups.push(async () => { proc.kill("SIGKILL"); await proc.exited })
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n")
  proc.stdin.flush()
  if (watcher !== "late") await proc.stdout.getReader().read()
  const exit = (ms: number) => Promise.race([proc.exited, Bun.sleep(ms).then(() => "running")])
  return { proc, path, write, exit }
}

for (const watcher of ["silent", "throwing"] as const) test(`a bridge whose watcher is ${watcher} exits when its tools file is removed`, async () => {
  const f = await bridge(watcher, { retireOnRemoval: true })
  expect(await f.exit(700)).toBe("running")
  rmSync(f.path)
  expect(await f.exit(3000)).toBe(0)
})

test("a bridge exits when its tools file is gone before the watch begins", async () => {
  expect(await (await bridge("late", { retireOnRemoval: true })).exit(3000)).toBe(0)
})

test("a tools file replaced by rename keeps the bridge", async () => {
  const f = await bridge("silent", { retireOnRemoval: true }), end = Date.now() + 1500
  for (let i = 0; Date.now() < end; i++) { f.write(`tool-${i}`); await Bun.sleep(1) }
  expect(await f.exit(200)).toBe("running")
})

for (const flags of [{}, { refreshOnCall: true, laneGeneration: "turn" }]) test(`a bridge without the removal flag stays when its tools file is removed: ${JSON.stringify(flags)}`, async () => {
  const f = await bridge("silent", flags)
  rmSync(f.path)
  expect(await f.exit(1500)).toBe("running")
})

test("a failing check other than a missing file keeps the bridge", async () => {
  const f = await bridge("silent", { retireOnRemoval: true }, `fs.stat = (_path, done) => done(Object.assign(new Error("denied"), { code: "EACCES" }));`)
  rmSync(f.path)
  expect(await f.exit(1500)).toBe("running")
})

test("the removal check does not keep the process alive", async () => {
  const f = await bridge("silent", { retireOnRemoval: true }, "process.exit = () => {};")
  f.proc.stdin.end()
  expect(await f.exit(3000)).toBe(0)
})

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { spawn, spawnSync } from "node:child_process"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { checkLogin, cleanupScratch, clearActive, createScratch, markActive, releaseScratch, stopGroup } from "../scripts/live/safety"

const deadPid = "2147483647"
let root = ""
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "live-cleanup-")) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

function abandoned(name: string, active?: string): string {
  const path = join(root, `kiro-live-${name}`)
  mkdirSync(path, { mode: 0o700 }); writeFileSync(join(path, "owner.pid"), deadPid)
  if (active !== undefined) writeFileSync(join(path, "active"), active)
  return path
}

test("another runner's sweep keeps a directory whose interrupted login check is still running", async () => {
  const path = abandoned("login"), abort = new AbortController(); let finish!: () => void
  const checked = new Promise<void>(done => { finish = done }), result = checkLogin(path, () => checked, abort.signal, 20)
  abort.abort(new Error("interrupted")); await expect(result).rejects.toThrow("interrupted")
  expect(releaseScratch(path)).toBe(false); cleanupScratch(root); expect(existsSync(path)).toBe(true)
  finish(); await Bun.sleep(0)
  cleanupScratch(root); expect(existsSync(path)).toBe(false)
})

test("a settled or failed login check leaves nothing that blocks removal", async () => {
  const path = abandoned("settled")
  expect(await checkLogin(path, async () => { expect(readFileSync(join(path, "active"), "utf8")).toBe("preflight\n"); return 7 }, new AbortController().signal)).toBe(7)
  await expect(checkLogin(path, async () => { throw new Error("probe") }, new AbortController().signal)).rejects.toThrow("probe")
  await expect(checkLogin(path, async () => 7, AbortSignal.abort(new Error("early")))).rejects.toThrow("early")
  expect(releaseScratch(path)).toBe(true); expect(existsSync(path)).toBe(false)
})

test("only a complete, dead worker group makes a marked directory removable", () => {
  const kept = ["launching\n", "preflight\n", "", deadPid, "0\n", "1\n", "-5\n", `${deadPid}\nx`, `${deadPid}${" ".repeat(100000)}\n`].map((active, i) => abandoned(`kept-${i}`, active))
  const removed = abandoned("removed", `${deadPid}\n`)
  cleanupScratch(root)
  for (const path of kept) expect(existsSync(path)).toBe(true)
  expect(existsSync(removed)).toBe(false)
})

test("a group outlives its leader and holds the directory until it is stopped", async () => {
  const path = abandoned("group"), leader = spawn("/bin/sh", ["-c", "sleep 30 & exit 0"], { detached: true, stdio: "ignore" })
  try {
    markActive(path, String(leader.pid)); await new Promise(done => leader.once("exit", done))
    expect(() => process.kill(leader.pid!, 0)).toThrow()
    cleanupScratch(root); expect(existsSync(path)).toBe(true)
  } finally { expect(await stopGroup(leader.pid!)).toBe(true) }
  cleanupScratch(root); expect(existsSync(path)).toBe(false)
}, 20000)

test("a group that cannot be confirmed gone is reported after the limit", async () => {
  const kill = spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("denied"), { code: "EPERM" }) })
  try { expect(await stopGroup(4242, 60)).toBe(false) } finally { kill.mockRestore() }
})

test("linked, special and oversized markers keep the directory and their targets", () => {
  const outside = join(root, "outside"); writeFileSync(outside, `${deadPid}\n`)
  const linkedOwner = abandoned("linked-owner"); rmSync(join(linkedOwner, "owner.pid")); symlinkSync(outside, join(linkedOwner, "owner.pid"))
  const linkedActive = abandoned("linked-active"); symlinkSync(outside, join(linkedActive, "active"))
  const pipe = abandoned("pipe"); expect(spawnSync("mkfifo", [join(pipe, "active")]).status).toBe(0)
  const oversized = abandoned("oversized"); appendFileSync(join(oversized, "owner.pid"), " ".repeat(1 << 20))
  cleanupScratch(root)
  for (const path of [linkedOwner, linkedActive, pipe, oversized, outside]) expect(existsSync(path)).toBe(true)
})

test("another user's directory or marker is left alone", () => {
  const directory = abandoned("a"), uid = process.getuid!(), getuid = spyOn(process, "getuid")
  try {
    getuid.mockReturnValue(uid + 1); cleanupScratch(root); expect(existsSync(directory)).toBe(true)
    getuid.mockReturnValueOnce(uid); cleanupScratch(root); expect(existsSync(directory)).toBe(true)
  } finally { getuid.mockRestore() }
  cleanupScratch(root); expect(existsSync(directory)).toBe(false)
})

test.skipIf(process.getuid?.() === 0)("an unreadable directory does not stop the sweep", () => {
  const locked = abandoned("a-locked"), stale = abandoned("b-stale"); chmodSync(locked, 0)
  try { cleanupScratch(root); expect(existsSync(locked)).toBe(true); expect(existsSync(stale)).toBe(false) }
  finally { chmodSync(locked, 0o700) }
})

test("the runner removes its own directory only after the marker is cleared", () => {
  const path = abandoned("own"); markActive(path, "launching")
  expect(releaseScratch(path)).toBe(false); expect(existsSync(path)).toBe(true)
  clearActive(path); expect(releaseScratch(path)).toBe(true); expect(existsSync(path)).toBe(false)
})

for (const [mode, accepted] of [[0o777, false], [0o770, false], [0o1777, true], [0o700, true], [0o755, true]] as const)
  test(`a temporary directory with mode ${mode.toString(8)} is ${accepted ? "used" : "refused before the sweep and before new scratch"}`, () => {
    const stale = abandoned("stale"); chmodSync(root, mode)
    if (accepted) {
      cleanupScratch(root); expect(existsSync(stale)).toBe(false)
      expect(existsSync(createScratch(root))).toBe(true)
    } else {
      expect(() => cleanupScratch(root)).toThrow("without the sticky bit"); expect(existsSync(stale)).toBe(true)
      expect(() => createScratch(root)).toThrow("without the sticky bit"); expect(readdirSync(root)).toEqual(["kiro-live-stale"])
    }
  })

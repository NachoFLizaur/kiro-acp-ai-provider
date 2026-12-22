import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { getSessionFilePath, loadClearBoundary, loadPersistedSession, persistSession, replacePersistedSessions } from "../src/session-storage"
import { isolateSessionStorage } from "./session-test-storage"

let cwd = "", restore = () => {}
beforeEach(() => { cwd = fs.mkdtempSync(join(tmpdir(), "clear-rebind-")); restore = isolateSessionStorage(cwd) })
afterEach(() => { restore(); fs.rmSync(cwd, { recursive: true, force: true }) })

function save(key: string, id: string, extra: Record<string, unknown> = {}) {
  persistSession(cwd, id, key, "inline", "v3")
  const path = getSessionFilePath(cwd, key)
  fs.writeFileSync(path, JSON.stringify({ ...JSON.parse(fs.readFileSync(path, "utf8")), ...extra }))
}
const expired = { lastUsed: Date.now() - 25 * 60 * 60 * 1000 }

for (const known of [[], ["conversation"]]) test(`an expired mapping is rebound to the cleared session, known keys=${known.length}`, () => {
  save("conversation", "old", expired)
  const failed: string[] = []
  expect(replacePersistedSessions(cwd, "old", "new", "inline", known, failed)).toEqual(["conversation"])
  expect(failed).toEqual([])
  expect(loadPersistedSession(cwd, "conversation")).toMatchObject({ kiroSessionId: "new", cleared: true, supersededSessionId: "old" })
  expect(loadClearBoundary(cwd, "conversation")).toEqual({})
})

test("an expired mapping of another session or engine is left alone without counting as a failure", () => {
  save("newer", "other", expired)
  save("legacy", "old", { ...expired, engine: "v2" })
  const before = ["newer", "legacy"].map(key => fs.readFileSync(getSessionFilePath(cwd, key), "utf8"))
  const failed: string[] = []
  expect(replacePersistedSessions(cwd, "old", "new", "inline", ["newer", "legacy"], failed)).toEqual([])
  expect(failed).toEqual([])
  expect(["newer", "legacy"].map(key => fs.readFileSync(getSessionFilePath(cwd, key), "utf8"))).toEqual(before)
})

test("a mapping that cannot be written is reported while the others are rebound", () => {
  save("first", "old")
  save("second", "old")
  const rename = fs.renameSync
  const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (to === getSessionFilePath(cwd, "second")) throw new Error("disk full")
    rename(from, to)
  })
  const failed: string[] = []
  try { expect(replacePersistedSessions(cwd, "old", "new", "inline", [], failed)).toEqual(["first"]) }
  finally { spy.mockRestore() }
  expect(failed).toEqual(["second"])
  expect(loadPersistedSession(cwd, "second")?.kiroSessionId).toBe("old")
})

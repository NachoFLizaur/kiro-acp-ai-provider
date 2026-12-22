import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import {
  clearPersistedSession, getSessionFilePath, loadPersistedSession, loadPromptHashes, persistPromptHashes, persistSession
} from "../src/session-storage"
import { isolateSessionStorage } from "./session-test-storage"

function storage(run: (cwd: string) => void) {
  const cwd = mkdtempSync(join(tmpdir(), "kiro-storage-")), restore = isolateSessionStorage(cwd)
  try { run(cwd) } finally { restore(); rmSync(cwd, { recursive: true, force: true }) }
}

test("a conversation with a long plain id is saved and found again", () => storage(cwd => {
  for (const length of [200, 220, 221, 230, 240, 255, 2000]) {
    const id = "a".repeat(length)
    persistSession(cwd, `session-${length}`, id, "agent", "v3")
    persistPromptHashes(cwd, id, [`hash-${length}`])
    expect(loadPersistedSession(cwd, id)?.kiroSessionId).toBe(`session-${length}`)
    expect(loadPromptHashes(cwd, id)).toEqual([`hash-${length}`])
  }
  expect(readdirSync(dirname(getSessionFilePath(cwd)))).toHaveLength(14)
}))

test("two long ids with the same start keep separate records", () => storage(cwd => {
  const first = `${"a".repeat(240)}1`, second = `${"a".repeat(240)}2`
  persistSession(cwd, "one", first, "agent", "v3")
  persistSession(cwd, "two", second, "agent", "v3")
  expect([first, second].map(id => loadPersistedSession(cwd, id)?.kiroSessionId)).toEqual(["one", "two"])
  clearPersistedSession(cwd, first)
  expect(loadPersistedSession(cwd, first)).toBeNull()
  expect(loadPersistedSession(cwd, second)?.kiroSessionId).toBe("two")
}))

test("ids whose plain name works keep their file", () => storage(cwd => {
  for (const length of [1, 64, 220]) {
    const id = "b".repeat(length)
    expect(basename(getSessionFilePath(cwd, id))).toBe(`${id}.json`)
  }
  const id = "c".repeat(228), plain = join(dirname(getSessionFilePath(cwd)), `${id}.json`)
  mkdirSync(dirname(plain), { recursive: true })
  writeFileSync(plain, JSON.stringify({ kiroSessionId: "saved", lastUsed: Date.now(), engine: "v3", affinityId: id }))
  expect(loadPersistedSession(cwd, id)?.kiroSessionId).toBe("saved")
}))

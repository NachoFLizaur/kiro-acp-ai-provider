import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { getSessionFilePath, persistSession } from "../src/session-storage"
import { failureFixture } from "./failure-fixtures"

test("recovery fixtures isolate session writes and restore the data directory", async () => {
  const previous = process.env.XDG_DATA_HOME
  const h = failureFixture()
  try {
    expect(process.env.XDG_DATA_HOME).toBe(join(h.cwd, "data"))
    persistSession(h.cwd, "saved", "conversation")
    expect(getSessionFilePath(h.cwd, "conversation").startsWith(join(h.cwd, "data"))).toBe(true)
    expect(existsSync(getSessionFilePath(h.cwd, "conversation"))).toBe(true)
  } finally {
    await h.dispose()
  }
  expect(process.env.XDG_DATA_HOME).toBe(previous)
  expect(existsSync(h.cwd)).toBe(false)
})

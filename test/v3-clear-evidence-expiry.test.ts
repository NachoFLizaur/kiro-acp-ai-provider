import { expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import {
  getSessionFilePath, loadClearBoundary, loadPromptCancellation, loadPromptHashes, persistClearPrefix, persistPromptHashes
} from "../src/session-storage"
import { sessionFixture } from "./session-choice-fixture"

test("saving a clear boundary does not renew expired fingerprints or cancellation evidence", async () => {
  const h = sessionFixture("v3"), boundary = { prefix: ["a".repeat(40)], start: "c".repeat(40) }, hashes = ["b".repeat(40)]
  const evidence = () => [loadPromptHashes(h.cwd, "chat"), loadPromptCancellation(h.cwd, "chat", hashes)]
  try {
    h.save("saved", "chat")
    persistPromptHashes(h.cwd, "chat", hashes, "saved")
    persistClearPrefix(h.cwd, "chat", "saved", {})
    expect(evidence()).toEqual([hashes, true])
    const path = getSessionFilePath(h.cwd, "chat").replace(/\.json$/, ".prompt.json")
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), lastUsed: Date.now() - 25 * 60 * 60 * 1000 }))
    expect(evidence()).toEqual([null, false])
    persistClearPrefix(h.cwd, "chat", "saved", boundary)
    expect(evidence()).toEqual([null, false])
    expect(loadClearBoundary(h.cwd, "chat")).toEqual(boundary)
  } finally { await h.dispose() }
})

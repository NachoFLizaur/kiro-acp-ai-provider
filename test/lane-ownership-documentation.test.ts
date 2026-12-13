import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

test("both engines document stream-owned lane cleanup", () => {
  expect(readFileSync(new URL("../README.md", import.meta.url), "utf8")).toContain("Both engines unregister only a stream's own tool handler, so late cleanup cannot remove a newer stream's lane.")
})

import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

test("both engines document change-only bridge list notifications", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8")
  expect(readme).toContain("Both engines send `tools/list_changed` only when tool definitions change.")
})

test("anonymous continuation documentation starts with unique call identity", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8")
  expect(readme).toContain("A unique anonymous tool-call ID can resume its turn without a digest.")
  expect(readme).toContain("When several turns claim the same ID, the normalized-prefix digest must identify exactly one; ambiguous matches are refused.")
})

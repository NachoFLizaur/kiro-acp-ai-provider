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

test("shared release guidance includes extraction, Windows identity and shutdown admission", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8")
  expect(readme).toContain("Both engines use content-hash names for extracted bridges and verify the file hash before reuse.")
  expect(readme).toContain("The resolved extraction directory and bridge file must belong to the current user and not be other-writable; group-write is allowed for the user's primary group. Ancestors are not checked, and data-directory symlinks are followed. Windows skips POSIX ownership and mode checks.")
  expect(readme).toContain("Windows log hints require matching nonzero file identities on both engines.")
  expect(readme).toContain("Both engines reject late session replies after shutdown rather than registering them.")
})

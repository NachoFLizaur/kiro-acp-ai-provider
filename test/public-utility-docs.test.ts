import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const auth = readFileSync(new URL("../src/kiro-auth.ts", import.meta.url), "utf8")
function documentation(name: string): string {
  return auth.match(new RegExp(`/\\*\\*((?:(?!\\*/)[\\s\\S])*)\\*/\\nexport (?:async )?function ${name}\\(`))?.[1] ?? ""
}

test("auth utility documentation preserves the authority and version contracts", () => {
  const sync = documentation("verifyAuth"), async = documentation("verifyAuthAsync")
  expect(sync).toContain("kiro-cli whoami --format json")
  expect(sync).toContain("credential store")
  expect(sync).toContain("tokenPath")
  expect(sync).toContain("refresh source")
  expect(sync).toContain("auto-re-authenticates")
  expect(sync).toContain("@since 3.4.0 `options.env`")
  expect(async).toContain("@since 3.1.0")
  expect(async).toContain("@since 3.3.0 `options.fresh`")
  expect(async).toContain("@since 3.4.0 `options.env`")
})

test("the README explains child host isolation and persisted first-message resets", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8")
  expect(readme.includes("Each distinct child host session id in `x-opencode-session-id` gets its own process")).toBe(true)
  expect(readme.includes("`interceptSessionAffinity` helper resets affinity when the first normalized non-system message differs from its stored fingerprint")).toBe(true)
})

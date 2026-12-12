import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { PAGE_CHARS } from "../src/tool-result-pager"

test("v3 paging documents its reader, threshold, caps and expiry", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8")
  const pager = readFileSync(new URL("../src/tool-result-pager.ts", import.meta.url), "utf8")
  const limits = Object.fromEntries([...pager.matchAll(/const (RESULT_CHARS|CACHE_CHARS|CACHE_ENTRIES|TTL_MS) = (\d+)/g)].map(match => [match[1], Number(match[2])]))
  expect(readme).toContain("read_tool_result_*")
  expect(readme).toContain(`${PAGE_CHARS.toLocaleString("en-US")} characters`)
  expect(readme).toContain(`${limits.RESULT_CHARS.toLocaleString("en-US")} characters per result`)
  expect(readme).toContain(`${limits.CACHE_CHARS.toLocaleString("en-US")} characters in total`)
  expect(readme).toContain(`${limits.CACHE_ENTRIES} results`)
  expect(readme).toContain(`${limits.TTL_MS / 60000} minutes after storage`)
  expect(readme).toContain("generation changes")
  expect(readme).toContain("plus a navigation footer")
})

import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

test("context resolution comments use at most two lines and consistent arrows", () => {
  const source = readFileSync(new URL("../src/kiro-acp-provider.ts", import.meta.url), "utf8")
  const lines = source.slice(0, source.indexOf("      contextWindow:")).trimEnd().split("\n")
  const comment: string[] = []
  while (lines.at(-1)?.trim().startsWith("//")) comment.unshift(lines.pop()!)
  expect(comment.length).toBeLessThanOrEqual(2)
  expect(comment.join("\n")).not.toContain("→")
  expect(comment.join("\n")).toContain("->")
})

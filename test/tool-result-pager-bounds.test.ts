import { expect, test } from "bun:test"
import { ToolResultPager } from "../src/tool-result-pager"
const id = (text: string) => /id="([a-f0-9]+)"/.exec(text)![1]
test("paged IDs are bridge-local and expire with their turn and time", () => {
  let now = 0
  const a = new ToolResultPager("reader", () => now)
  const b = new ToolResultPager("reader", () => now)
  a.setGeneration("a"); b.setGeneration("a")
  const key = id(a.first("x".repeat(80000), "a"))
  expect(b.read(key, 2).isError).toBe(true)
  expect(a.read(key, 2).isError).toBe(false)
  now = 300001; expect(a.read(key, 2).isError).toBe(true)
  const next = id(a.first("x".repeat(80000), "a"))
  a.setGeneration("b"); expect(a.read(next, 1).isError).toBe(true)
})
test("paging bounds retained entries and per-result size without file access", () => {
  const pager = new ToolResultPager("reader")
  const first = id(pager.first("x".repeat(80000)))
  for (let i = 0; i < 9; i++) pager.first("x".repeat(80000))
  expect(pager.read(first, 1).isError).toBe(true)
  const large = id(pager.first("x".repeat(800000)))
  expect(pager.read(large, 25).text).toContain("discarded")
  expect(pager.read(large, 26).isError).toBe(true)
  expect(pager.read("/etc/passwd", 1).isError).toBe(true)
  const budget = new ToolResultPager("reader")
  const oldest = id(budget.first("x".repeat(800000)))
  for (let i = 0; i < 4; i++) budget.first("x".repeat(800000))
  expect(budget.read(oldest, 1).isError).toBe(true)
})

test("an earlier-turn result cannot create or read pages in the current generation", () => {
  const pager = new ToolResultPager("reader")
  pager.setGeneration("new")
  const old = pager.first("x".repeat(80000), "old")
  expect(old).toEndWith("[Earlier-turn output truncated; paging expired.]")
  expect(old).not.toContain('id="')
  expect(old).not.toContain("Call reader")
  const current = pager.first("current".repeat(5000), "new")
  expect(pager.read(id(current), 2).isError).toBe(false)
})

test("page boundaries preserve surrogate pairs and reject non-integer page selectors", () => {
  const pager = new ToolResultPager("reader")
  const text = "x".repeat(19999) + "😀" + "y".repeat(20000)
  const first = pager.first(text), key = id(first)
  const parts = [1, 2, 3].map(page => pager.read(key, page).text.split("\n\n[Tool result page")[0])
  expect(parts.join("")).toBe(text)
  for (const page of [0, -1, 1.5, "2", NaN]) expect(pager.read(key, page).isError).toBe(true)
})

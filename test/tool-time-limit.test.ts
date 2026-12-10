import { expect, test } from "bun:test"
import { deriveToolTimeLimits } from "../src/tool-time-limit"

test("uses a 45-minute default with transport margins", () => {
  expect(deriveToolTimeLimits()).toEqual({
    callMs: 2_700_000, bridgeMs: 2_730_000, holdMs: 2_760_000,
  })
})

test("converts fractional minutes to whole milliseconds", () => {
  expect(deriveToolTimeLimits(0.5).callMs).toBe(30_000)
  expect(deriveToolTimeLimits(0.000025).callMs).toBe(1)
  expect(deriveToolTimeLimits(Number.MIN_VALUE).callMs).toBe(1)
})

test("caps all timers below the timer ceiling", () => {
  expect(deriveToolTimeLimits(Number.MAX_VALUE)).toEqual({
    callMs: 2_147_423_647, bridgeMs: 2_147_453_647,
    holdMs: 2_147_483_647,
  })
})

test("uses the default for non-finite or non-positive values", () => {
  for (const value of [Infinity, -Infinity, NaN, 0, -1]) {
    expect(deriveToolTimeLimits(value)).toEqual(deriveToolTimeLimits())
  }
})

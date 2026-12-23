import { expect, test } from "bun:test"
import { KiroModeError, V3_SESSION_CAUSES, type V3SessionCause } from "../src/acp-errors"

test("every agent-mode cause has a distinct one-line message and reason under the retry prefix", () => {
  const errors = Object.keys(V3_SESSION_CAUSES).map(cause => new KiroModeError(cause as V3SessionCause))
  expect(new Set(errors.map(error => error.message)).size).toBe(errors.length)
  expect(new Set(errors.map(error => (error.data as any).reason)).size).toBe(errors.length)
  for (const error of errors) {
    expect(error.message.startsWith("Kiro did not activate the configured agent mode: ")).toBe(true)
    expect(error.message.split("\n")).toHaveLength(1)
    expect((error.data as any).cause).toBe(error.modeCause)
  }
})

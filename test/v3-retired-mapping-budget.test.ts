import { expect } from "bun:test"
import { isolatedTests } from "./v3-contract-process"
const test = isolatedTests(import.meta.url)

test("saved-mapping hints for retired sessions are pruned back to the forgotten-id bound", async () => {
  const { v3Harness } = await import("./v3-fixtures")
  const { rememberSessionMapping, retireSession, sessionMappingKeys } = await import("../src/v3-turn-recovery")
  const { V3_FORGOTTEN_SESSION_LIMIT } = await import("../src/v3-session-registry")
  const h = v3Harness()
  try {
    const count = V3_FORGOTTEN_SESSION_LIMIT + 6
    for (let i = 0; i < count; i++) rememberSessionMapping(h.client, `s${i}`, `a${i}`)
    for (let i = 0; i < count; i++) await retireSession(h.client, `s${i}`)
    expect(sessionMappingKeys(h.client, "s0")).toEqual([])
    expect(sessionMappingKeys(h.client, `s${count - 1}`)).toEqual([`a${count - 1}`])
  } finally { await h.dispose() }
})

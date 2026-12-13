import { expect } from "bun:test"
import { isolatedTests } from "./v3-contract-process"
const test = isolatedTests(import.meta.url)

test("retirement unregisters the session lane even when no bridge-path cancellation matches it", async () => {
  const { activeCallFixture } = await import("./v3-call-fixture")
  const { retireSession } = await import("../src/v3-turn-recovery")
  const f = await activeCallFixture()
  try {
    f.server.getLaneRouter().unregister(f.session.sessionId)
    f.server.getLaneRouter().register(f.session.sessionId, () => {})
    expect(f.server.getLaneRouter().getLaneCount()).toBe(1)
    await retireSession(f.client, f.session.sessionId)
    expect(f.server.getLaneRouter().getLaneCount()).toBe(0)
  } finally { await f.dispose() }
})

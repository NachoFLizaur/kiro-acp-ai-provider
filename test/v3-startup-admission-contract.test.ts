import { expect } from "bun:test"
import { isolatedTests } from "./v3-contract-process"
const test = isolatedTests(import.meta.url)

test("host work is refused for a ready entry once startup readiness is withdrawn", async () => {
  const { permissionFixture } = await import("./v3-permission-fixtures")
  const h = await permissionFixture()
  try {
    expect(h.decide()).toEqual({ outcome: { outcome: "selected", optionId: "accept" } })
    Reflect.set(h.client, "v3StartupReady", false)
    expect(h.client.sessionUsable(h.session.sessionId, "tool")).toBe(false)
    expect(h.decide()).toEqual({ outcome: { outcome: "selected", optionId: "reject" } })
  } finally { await h.dispose() }
})

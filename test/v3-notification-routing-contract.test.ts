import { expect } from "bun:test"
import { isolatedTests } from "./v3-contract-process"
const test = isolatedTests(import.meta.url)
import { V3SessionRegistry } from "../src/v3-session-registry"

test("notifications for a forgotten id are not buffered during a creation", () => {
  const registry = new V3SessionRegistry()
  registry.forget("old")
  const ticket = registry.beginCreation()
  registry.observe("old", { kind: "tools", tags: [{ tag: "@bridge/read", source: "mcp" }] })
  expect(registry.bufferMeasurements()).toMatchObject({ entries: 0, bytes: 0, sessions: 0 })
  registry.endCreation(ticket)
})

test("notifications for a failed but not yet retired entry are not routed to the host", async () => {
  const { v3Harness } = await import("./v3-fixtures")
  const seen: string[] = []
  const h = v3Harness({ onExtension: method => { seen.push(method) } })
  try {
    await h.client.start()
    const session = await h.client.createSessionWithToolsPath(h.client.createSessionToolsFilePath("routing"))
    h.processes[0]!.notify("_kiro/policy/changed", { sessionId: session.sessionId })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(seen).toEqual(["_kiro/policy/changed"])
    Reflect.get(h.client, "v3Sessions").fail(session.sessionId, "foreign-mode")
    h.processes[0]!.notify("_kiro/policy/changed", { sessionId: session.sessionId })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(seen).toEqual(["_kiro/policy/changed"])
  } finally { await h.dispose() }
})

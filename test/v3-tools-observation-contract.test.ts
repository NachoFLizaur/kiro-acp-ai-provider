import { expect } from "bun:test"
import { isolatedTests } from "./v3-contract-process"
const test = isolatedTests(import.meta.url)
import { V3SessionRegistry } from "../src/v3-session-registry"

test("an own tag with an unknown source fails with unknown-tool-source, not foreign-tool", () => {
  const registry = new V3SessionRegistry()
  const entry = registry.begin("a", "own", "bridge")
  registry.observe("a", { kind: "tools", tags: [{ tag: "@bridge/read", source: "plugin" }] })
  expect(entry.status).toEqual({ kind: "failed", cause: "unknown-tool-source" })
})

test("a ready tooled session whose own tags disappear fails with own-tools-missing", () => {
  const registry = new V3SessionRegistry()
  const entry = registry.begin("a", "own", "bridge")
  registry.observe("a", { kind: "tools", tags: [{ tag: "@bridge/read", source: "mcp" }] })
  registry.complete(entry, { sessionId: "a", modes: { currentModeId: "own", availableModes: [] },
    configOptions: [{ id: "mode", currentValue: "own" }], models: { currentModelId: "model", availableModels: [] } })
  expect(entry.status).toEqual({ kind: "ready" })
  registry.observe("a", { kind: "tools", tags: [] })
  expect(entry.status).toEqual({ kind: "failed", cause: "own-tools-missing" })
})

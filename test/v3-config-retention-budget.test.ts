import { expect, test } from "bun:test"
import { V3SessionRegistry } from "../src/v3-session-registry"

test("live configuration updates retain consumed fields only and fail closed on aggregate overflow", () => {
  const registry = new V3SessionRegistry(), entry = registry.begin("budget", "own")
  registry.observe("budget", { kind: "tools", tags: [] })
  registry.complete(entry, { sessionId: "budget", modes: { currentModeId: "own", availableModes: [] }, models: { currentModelId: "model", availableModels: [] },
    configOptions: [{ id: "mode", currentValue: "own" }] })
  expect(entry.status.kind).toBe("ready")
  registry.observe("budget", { kind: "config", configOptions: [{ id: "model", currentValue: "model", unused: "discard",
      options: [{ value: "model", name: "Model", _meta: { kiro: { hasEffort: true, unused: "discard" }, unused: "discard" } }] }] })
  expect(JSON.stringify(entry.configOptions)).not.toContain("discard")
  for (let i = 0; i < 40 && entry.status.kind === "ready"; i++)
    registry.observe("budget", { kind: "config", configOptions: [{ id: `extra-${i}`, currentValue: "unused", payload: "x".repeat(65536) }] })
  expect(entry.status).toEqual({ kind: "failed", cause: "config-overflow" })
  expect(entry.configOptions!.length).toBeLessThanOrEqual(3)
  expect(Buffer.byteLength(JSON.stringify(entry.configOptions))).toBeLessThanOrEqual(262144)
})

test("unmeasurable configuration cannot hide a foreign mode behind a serialization failure", () => {
  const registry = new V3SessionRegistry(), entry = registry.begin("deep", "own")
  registry.observe("deep", { kind: "tools", tags: [] })
  registry.complete(entry, {
    sessionId: "deep",
    modes: { currentModeId: "own", availableModes: [] },
    models: { currentModelId: "model", availableModels: [] },
    configOptions: [{ id: "mode", currentValue: "own" }]
  })
  const payload: any = {}; payload.self = payload
  expect(() => registry.observe("deep", { kind: "config", configOptions: [{ id: "extra", currentValue: "unused", payload }, { id: "mode", currentValue: "foreign" }] })).not.toThrow()
  expect(entry.status).toEqual({ kind: "failed", cause: "config-overflow" })
})

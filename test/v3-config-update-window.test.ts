import { expect, spyOn, test } from "bun:test"
import { SESSION_CONFIG_LIMITS } from "../src/kiro-engine"
import { V3SessionRegistry } from "../src/v3-session-registry"

const models = Array.from({ length: 25 }, (_, index) => ({
  value: index ? `model-${index}` : "model", name: `Model ${index}`, description: "d".repeat(500),
  _meta: { kiro: { hasEffort: true, effortLevels: ["low", "high"], defaultEffortLevel: "low" } }
}))
const update = (index: number) => ({ kind: "config" as const, configOptions: [
  { id: "mode", currentValue: "own" },
  { id: "model", currentValue: models[index % 25]!.value, options: models },
  { id: "effortLevel", currentValue: "low", options: [{ value: "low" }, { value: "high" }] },
] })

test("a long session survives any number of model switches but not a burst of updates", () => {
  let now = 1_000_000
  const clock = spyOn(Date, "now").mockImplementation(() => now)
  try {
    const registry = new V3SessionRegistry(), entry = registry.begin("long", "own")
    registry.observe("long", { kind: "tools", tags: [] })
    registry.complete(entry, { sessionId: "long", modes: { currentModeId: "own", availableModes: [] },
      models: { currentModelId: "model", availableModels: [] }, configOptions: [{ id: "mode", currentValue: "own" }] })
    for (let i = 0; i < 1000; i++) {
      registry.observe("long", update(i))
      now += 5_000
    }
    expect(entry.status.kind).toBe("ready")
    expect(entry.session?.models?.currentModelId).toBe(models[999 % 25]!.value)
    expect(Buffer.byteLength(JSON.stringify(entry.configOptions))).toBeLessThan(SESSION_CONFIG_LIMITS.retainedBytes)
    for (let i = 0; i < 200; i++) registry.observe("long", update(i))
    expect(entry.status).toEqual({ kind: "failed", cause: "config-overflow" })
  } finally { clock.mockRestore() }
})

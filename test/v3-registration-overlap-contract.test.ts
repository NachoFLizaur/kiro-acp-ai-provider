import { expect } from "bun:test"
import { isolatedTests } from "./v3-contract-process"
const test = isolatedTests(import.meta.url)
import { V3SessionRegistry } from "../src/v3-session-registry"

test("a load cannot replace a registration or load that is still in flight", () => {
  const registry = new V3SessionRegistry()
  const creating = registry.begin("a", "own")
  expect(() => registry.begin("a", "own", undefined, true)).toThrow("superseded")
  expect(registry.get("a")).toBe(creating)
  const loading = registry.begin("b", "own", undefined, true)
  expect(() => registry.begin("b", "own", undefined, true)).toThrow("superseded")
  expect(registry.get("b")).toBe(loading)
})

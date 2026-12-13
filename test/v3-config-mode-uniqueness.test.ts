import { expect } from "bun:test"
import { isolatedTests } from "./v3-contract-process"
const test = isolatedTests(import.meta.url)
import { checkInlineSessionMode } from "../src/kiro-engine"

test("a reply with two mode config options is refused even when the first matches", () => {
  const session = { sessionId: "a", modes: { currentModeId: "own", availableModes: [] }, models: { currentModelId: "model", availableModels: [] },
    configOptions: [{ id: "mode", currentValue: "own" }, { id: "mode", currentValue: "vibe" }] }
  expect(() => checkInlineSessionMode(session, "own")).toThrow("config mode mismatch")
})

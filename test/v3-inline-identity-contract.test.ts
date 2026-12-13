import { expect } from "bun:test"
import { isolatedTests } from "./v3-contract-process"
const test = isolatedTests(import.meta.url)
import { inlineAgentId } from "../src/kiro-engine"

test("a private-cwd client uses the shared toolless agent id even when it names an agent", () => {
  expect(inlineAgentId({ agent: "kiro-acp-model-catalog", privateSessionCwd: true })).toBe("kiro-acp-sdk-toolless")
  expect(inlineAgentId({ agent: "kiro-acp-model-catalog" })).toMatch(/^kiro-acp-sdk-[0-9a-f]{32}$/)
})

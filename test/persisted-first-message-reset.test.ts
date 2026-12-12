import { expect, test } from "bun:test"
import { hashPromptMessages, interceptSessionAffinity } from "../src/session-affinity"
test("a changed first message invalidates a persisted prefix", () => {
  const stored = hashPromptMessages([{ role: "user", content: [{ type: "text", text: "old" }] }])
  const result = interceptSessionAffinity({ prompt: [{ role: "user", content: [{ type: "text", text: "new" }] }], tools: [{ type: "function", name: "echo", inputSchema: { type: "object" } }], headers: { "x-session-affinity": "same" } } as any, new Map(), { load: () => stored, save() {} })
  expect(result.headers?.["x-session-reset"]).toBe("true")
})

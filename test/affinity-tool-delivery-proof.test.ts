import { expect, test } from "bun:test"
import { hashPromptMessages, interceptSessionAffinity } from "../src/session-affinity"

const prefix: any[] = [
  { role: "user", content: [{ type: "text", text: "first" }] },
  { role: "assistant", content: [{ type: "tool-call", toolCallId: "call", toolName: "echo", input: {} }] },
  { role: "tool", content: [{ type: "tool-result", toolCallId: "call", toolName: "echo", output: { type: "text", value: "not delivered before crash" } }] },
]
const options: any = {
  headers: { "x-session-affinity": "conversation" },
  tools: [{ type: "function", name: "echo", inputSchema: {} }],
  prompt: [...prefix, { role: "user", content: [{ type: "text", text: "next" }] }]
}

test("persisted interception hashes alone cannot restore a v2 tool-result suffix", () => {
  const result = interceptSessionAffinity(options, new Map(), { load: () => hashPromptMessages(prefix), save() {} })
  expect(result.headers?.["x-session-reset"]).toBe("true")
})

test("an explicitly eligible v3 store retains the existing tool-result restoration", () => {
  const store: any = { load: () => hashPromptMessages(prefix), save() {}, canRestoreToolResults: () => true }
  const result = interceptSessionAffinity(options, new Map(), store)
  expect(result.headers?.["x-session-reset"]).toBeUndefined()
})

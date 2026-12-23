import { expect, test } from "bun:test"
import { formatConversationReplay } from "../src/kiro-acp-model"

test("a query just under the limit is sent with what is left of its turn", () => {
  const query = "q".repeat(261_927)
  const text = formatConversationReplay([
    { role: "user", content: [{ type: "text", text: "old" }] },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "c", toolName: "read", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "c", toolName: "read", output: { type: "text", value: "r".repeat(5000) } }] },
    { role: "user", content: [{ type: "text", text: query }] },
  ] as any)
  expect(text.length).toBeLessThanOrEqual(262_144)
  expect(text).toContain("User: old\n\nAssistant: Earlier tool call: read {}\n\nTool output:\n[Replay group truncated.]")
  expect(text).toEndWith(query)
})

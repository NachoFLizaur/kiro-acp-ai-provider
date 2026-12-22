import { expect, test } from "bun:test"
import { formatConversationReplay } from "../src/kiro-acp-model"

const user = (text: string): any => ({ role: "user", content: [{ type: "text", text }] })
const call = (toolCallId: string, input: any, toolName = "write"): any => ({ type: "tool-call", toolCallId, toolName, input })
const result = (toolCallId: string, output: any, toolName = "write"): any => ({ role: "tool", content: [{ type: "tool-result", toolCallId, toolName, output }] })
const ok = { type: "text", value: "ok" }

test("a replay says which of two parallel calls failed", () => {
  const calls = { role: "assistant", content: [call("a", { file: "A" }), call("b", { file: "B" })] }
  const text = formatConversationReplay([
    user("task"), calls, result("b", { type: "error-text", value: "disk full" }), result("a", ok), user("next")
  ] as any)
  expect(text).toContain('Earlier tool call: write (call 1) {"file":"A"}')
  expect(text).toContain('Earlier tool call: write (call 2) {"file":"B"}')
  expect(text).toContain("Tool error (call 2):\ndisk full")
  expect(text).toContain("Tool output (call 1):\nok")
})

test("a call without a parallel completed call is not numbered", () => {
  const text = formatConversationReplay([
    user("task"), { role: "assistant", content: [call("a", { file: "A" }), call("b", { file: "B" })] }, result("a", ok), user("next")
  ] as any)
  expect(text).toContain('Earlier tool call: write {"file":"A"}')
  expect(text).not.toContain('{"file":"B"}')
  expect(text).toContain("Tool output:\nok")
})

test("a result belongs to the latest call when an id is reused", () => {
  const text = formatConversationReplay([
    user("one"), { role: "assistant", content: [call("call_0", { step: "UNFINISHED" })] },
    user("two"), { role: "assistant", content: [call("call_0", { step: "SECOND" })] }, result("call_0", ok),
    user("three"), { role: "assistant", content: [call("call_0", { step: "THIRD" })] }, result("call_0", ok), user("next")
  ] as any)
  expect(text).not.toContain("UNFINISHED")
  expect(text).toContain("SECOND")
  expect(text).toContain("THIRD")
})

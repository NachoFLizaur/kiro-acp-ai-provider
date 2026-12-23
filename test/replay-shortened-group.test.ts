import { expect, test } from "bun:test"
import { formatConversationReplay } from "../src/kiro-acp-model"

const user = (text: string): any => ({ role: "user", content: [{ type: "text", text }] })
const call = (toolCallId: string, input: any): any => ({ type: "tool-call", toolCallId, toolName: "write", input })
const result = (toolCallId: string, output: any): any =>
  ({ role: "tool", content: [{ type: "tool-result", toolCallId, toolName: "write", output }] })
const render = (prompt: any[], contextWindow = 300) => {
  const text = formatConversationReplay(prompt, undefined, 0, { contextWindow })
  expect(text.length).toBeLessThanOrEqual(contextWindow * 4)
  expect(text).toContain("[Replay group truncated.]")
  return text
}

test.each([
  [{ type: "execution-denied", reason: "x".repeat(6000) }, "Tool call denied by the user:"],
  [{ type: "error-text", value: "x".repeat(6000) }, "Tool error:"],
  [{ type: "text", value: "x".repeat(6000) }, "Tool output:"],
])("a shortened result keeps its outcome and the call's arguments: %#", (output, label) => {
  const text = render([user("task"), { role: "assistant", content: [call("c", { record: "RECORD_7" })] }, result("c", output), user("next")])
  expect(text).toContain('Earlier tool call: write {"record":"RECORD_7"}')
  expect(text).toContain(`${label}\n[Replay group truncated.]\nxxx`)
})

test("a short parallel result stays whole beside a long one", () => {
  const text = render([
    user("task"), { role: "assistant", content: [call("a", { file: "A" }), call("b", { file: "B" })] },
    result("a", { type: "error-text", value: "disk full" }), result("b", { type: "text", value: "x".repeat(6000) }), user("next")
  ], 400)
  expect(text).toContain("Tool error (call 1):\ndisk full")
  expect(text).toContain("Tool output (call 2):\n[Replay group truncated.]\nxxx")
})

test("long arguments keep their start, without splitting escaped characters", () => {
  for (let shift = 0; shift < 5; shift++) {
    const text = render([
      user("task"), { role: "assistant", content: [call("c", { path: "FILE_A", content: "p".repeat(shift) + "&".repeat(3000) })] },
      result("c", { type: "text", value: "done" }), user("next")
    ])
    expect(text).toContain('Earlier tool call: write {"path":"FILE_A"')
    expect(text).toContain("Tool output:\ndone")
    expect(text).not.toMatch(/&(?!(amp|lt|gt);)/)
  }
})

test("a message sent while the tool ran stays between the call and its result", () => {
  const text = render([
    user("task"), { role: "assistant", content: [call("c", {})] }, user("STOP_IT"), result("c", { type: "text", value: "x".repeat(6000) })
  ])
  const order = ["Earlier tool call: write", "User: STOP_IT", "Tool output:"].map(item => text.indexOf(item))
  expect(order.every(index => index >= 0)).toBe(true)
  expect(order).toEqual([...order].sort((a, b) => a - b))
})

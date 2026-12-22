import { expect, test } from "bun:test"
import { formatConversationReplay } from "../src/kiro-acp-model"
import { user } from "./session-choice-fixture"

const call = { type: "tool-call", toolCallId: "c1", toolName: "search", input: { q: "x" } }
const result = (output: unknown) => ({ type: "tool-result", toolCallId: "c1", toolName: "search", output })
const text = (value: string) => ({ type: "text", text: value })
const replay = (messages: any[]) => formatConversationReplay([user("find it"), ...messages, user("go on")])

for (const [name, output, line] of [
  ["text", { type: "text", value: "FOUND" }, "Tool output:\nFOUND"],
  ["a failure", { type: "error-text", value: "BROKEN" }, "Tool error:\nBROKEN"],
  ["a refusal", { type: "execution-denied", reason: "NO" }, "Tool call denied by the user:\nNO"],
] as const) test(`a replay shows a tool result inside an assistant message: ${name}`, () => {
  const inside = replay([{ role: "assistant", content: [text("looking"), call, result(output)] }])
  expect(inside).toContain(line)
  expect(inside).toBe(replay([
    { role: "assistant", content: [text("looking"), call] }, { role: "tool", content: [result(output)] }
  ]))
})

test("a replay keeps the text after a result inside an assistant message behind the result", () => {
  const body = replay([{ role: "assistant", content: [call, result({ type: "text", value: "FOUND" }), text("it is there")] }])
  const positions = ["Earlier tool call: search", "FOUND", "Assistant: it is there"].map(part => body.indexOf(part))
  expect(positions).not.toContain(-1)
  expect(positions).toEqual([...positions].sort((a, b) => a - b))
})

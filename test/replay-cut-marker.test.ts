import { expect, test } from "bun:test"
import { formatConversationReplay } from "../src/kiro-acp-model"

const MARKER = "[Earlier conversation truncated.]"
const user = (text: string): any => ({ role: "user", content: [{ type: "text", text }] })
const rounds = (count: number, id: string, size = 500): any[] => Array.from({ length: count }, (_, i) => [
  { role: "assistant", content: [{ type: "tool-call", toolCallId: `${id}${i}`, toolName: "look", input: { id: `${id}${i}` } }] },
  { role: "tool", content: [{ type: "tool-result", toolCallId: `${id}${i}`, toolName: "look", output: { type: "text", value: "r".repeat(size) } }] },
]).flat()

test("the marker stands where messages were dropped, once per gap", () => {
  const text = formatConversationReplay(
    [user("OLD"), { role: "assistant", content: [{ type: "text", text: "a".repeat(3000) }] }, user("TASK"), ...rounds(40, "c")] as any,
    undefined, 0, { contextWindow: 2000 })
  const [before, between, after, ...rest] = text.split(MARKER)
  expect(before).not.toContain("User:")
  expect(between!.trim()).toBe("User: TASK")
  expect(after).toStartWith("\n\nAssistant: Earlier tool call: look")
  expect(rest).toEqual([])
  expect(text.length).toBeLessThanOrEqual(8000)
})

test("a cut fills the budget instead of dropping more than needed", () => {
  const text = formatConversationReplay([user("TASK"), ...rounds(40, "c")] as any, undefined, 0, { contextWindow: 2000 })
  expect(text.length).toBeGreaterThan(4000 - 600)
})

test("nothing is marked as dropped when only a message was shortened", () => {
  const text = formatConversationReplay([user("TASK"), ...rounds(1, "c", 9000)] as any, undefined, 0, { contextWindow: 1000 })
  expect(text).toContain("[Replay group truncated.]")
  expect(text).not.toContain(MARKER)
})

import { expect, test } from "bun:test"
import { formatConversationReplay } from "../src/kiro-acp-model"

function copiedPerCharacter(count: number, content: (index: number) => any[]): number {
  const prompt: any[] = Array.from({ length: count }, (_, i) => content(i)).flat()
  prompt.push({ role: "user", content: [{ type: "text", text: "next" }] })
  const join = Array.prototype.join
  let copied = 0
  Array.prototype.join = function (separator) {
    const text = join.call(this, separator)
    copied += text.length
    return text
  }
  try { formatConversationReplay(prompt) } finally { Array.prototype.join = join }
  return copied / (count * 1000)
}

test("cutting a long history does not copy the rest of it for every dropped message", () => {
  const message = (i: number) => [{ role: i % 2 ? "assistant" : "user", content: [{ type: "text", text: "m".repeat(1000) }] }]
  expect(copiedPerCharacter(4000, message)).toBeLessThan(20)
})

test("a call with many results is joined once", () => {
  const ids = Array.from({ length: 1000 }, (_, i) => `c${i}`)
  const calls = [
    { role: "assistant", content: ids.map(toolCallId => ({ type: "tool-call", toolCallId, toolName: "look", input: {} })) },
    ...ids.map(toolCallId => ({ role: "tool", content: [
      { type: "tool-result", toolCallId, toolName: "look", output: { type: "text", value: "r".repeat(1000) } }] }))
  ]
  expect(copiedPerCharacter(1000, i => i === 0 ? calls : [])).toBeLessThan(20)
})

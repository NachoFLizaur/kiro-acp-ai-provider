import { expect, test } from "bun:test"
import { formatConversationReplay } from "../src/kiro-acp-model"

const user = (text: string): any => ({ role: "user", content: [{ type: "text", text }] })
const assistant = (text: string): any => ({ role: "assistant", content: [{ type: "text", text }] })
const render = (prompt: any[], contextWindow?: number) => formatConversationReplay(prompt, undefined, 0, { contextWindow })
const tokens = (text: string) => [...text].reduce((sum, char) => sum + (char.charCodeAt(0) > 0x7F ? 1 : 0.25), 0)

test("history outside ASCII is cut to the window counted as one token per character", () => {
  const text = render([user("old"), ...Array.from({ length: 40 }, () => [user("質".repeat(100)), assistant("答".repeat(100))]).flat(), user("next")], 2000)
  expect(tokens(text)).toBeLessThanOrEqual(2000)
  expect(tokens(text)).toBeGreaterThan(800)
  expect(text).toEndWith("next")
})

test.each(["答", "😀"])("one long message of %s is shortened to the same limit", character => {
  const text = render([user("old"), assistant(character.repeat(5000)), user("next")], 1000)
  expect(tokens(text)).toBeLessThanOrEqual(1000)
  expect(text).toContain(`[Replay message truncated.]\n${character}`)
  expect(text.isWellFormed()).toBe(true)
})

test("a query outside ASCII is sent without history when its characters fit", () => {
  const query = "質".repeat(3000)
  const text = render([user("old"), assistant("a".repeat(3000)), user(query)], 1000)
  expect(text).toEndWith(query)
  expect(text).not.toContain("aaa")
  expect(text).toContain("[Earlier conversation truncated.]")
  expect(() => render([user("old"), assistant("a"), user("質".repeat(5000))], 1000)).toThrow("exceed the replay context window")
})

test("an unknown window keeps counting characters", () => {
  const prompt = [user("old"), assistant("答".repeat(200_000)), user("next")]
  expect(render(prompt)).not.toContain("truncated.")
})

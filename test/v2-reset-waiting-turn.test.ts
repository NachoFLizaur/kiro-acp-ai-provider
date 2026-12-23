import { expect, test } from "bun:test"
import { replayRequests } from "./helpers/request-replay"
import { assistant, headers, system, tools, user } from "./helpers/ordinary-sequences"

const ask = [{ calls: [{ id: "c1", name: "read", input: { path: "c1" } }] }]

for (const engine of ["v2", "v3"] as const) for (const switched of [false, true])
  test(`${engine}: a revert while a tool call waits keeps the conversation on one session, model switch=${switched}`, async () => {
    const step = (prompt: any[], text: string) => ({ headers, tools, prompt: [system(), ...prompt], kiro: [{ text }], ...(switched ? { model: "other" } : {}) })
    const { prompts, results } = await replayRequests(engine, [
      { headers, tools, prompt: [system(), user("one")], kiro: ask },
      step([user("one, edited")], "a"),
      step([user("one, edited"), assistant("a"), user("two")], "b"),
      step([user("one, edited"), assistant("a"), user("two"), assistant("b"), user("three")], "c"),
    ])
    expect(new Set(prompts.slice(1).map(prompt => prompt.session)).size).toBe(1)
    expect(prompts[1]!.session).not.toBe(prompts[0]!.session)
    expect(prompts.slice(2).map(prompt => prompt.prompt[0].text)).toEqual(["two", "three"])
    expect(results.map(result => result.parts.at(-1)?.type)).toEqual(["finish", "finish", "finish", "finish"])
  }, 15_000)

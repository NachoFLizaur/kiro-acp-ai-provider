import { expect, test } from "bun:test"
import { replayRequests, type ReplayStep } from "./helpers/request-replay"
import { assistant, call, headers, result, system, tools, user } from "./helpers/ordinary-sequences"

const step = (prompt: any[], kiro: ReplayStep["kiro"]): ReplayStep => ({ headers, tools, prompt: [system(), ...prompt], kiro })
const ended: ReplayStep["kiro"] = [{ calls: [{ id: "c1", name: "read", input: { path: "c1" } }], collecting: true }, { pause: 40 }, { stop: "end_turn" }]
const history = [user("task"), assistant(call("c1")), result("c1")]

for (const engine of ["v2", "v3"] as const)
  test(`${engine}: a prompt that ends while its calls are collected gets their results with a new prompt`, async () => {
    const { prompts, results } = await replayRequests(engine, [
      step([user("task")], ended), step(history, [{ text: "done" }]),
      step([...history, assistant("done"), user("next")], [{ text: "ok" }]),
    ])
    expect(results[0]!.parts.filter(part => part.type === "tool-call").map(part => part.toolCallId)).toEqual(["c1"])
    expect(prompts).toHaveLength(3)
    expect(prompts[1]!.prompt[0].text).toContain("output of c1")
    expect(results[1]!.parts.filter(part => part.type === "text-delta").map(part => part.delta)).toEqual(["done"])
    expect(prompts[2]!.prompt).toEqual([{ type: "text", text: "next" }])
  }, 15_000)

test("v3: a turn that ended while its calls were collected can be cancelled", async () => {
  const { prompts } = await replayRequests("v3", [
    { ...step([user("task")], ended), interrupt: "turn" }, step(history, []),
  ])
  expect(prompts).toHaveLength(1)
}, 15_000)

import { expect, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { calls, heldCallsFixture, results, tools, user } from "./held-calls-fixture"
import { replayRequests } from "./helpers/request-replay"
import { assistant, call, headers, result, system, tools as hostTools, user as say } from "./helpers/ordinary-sequences"

const text = (value: string) => ({ type: "text", value })
const read = async (model: KiroACPLanguageModel, prompt: any[], ids: Record<string, string>) => {
  const parts: any[] = []
  for await (const part of (await model.doStream({ tools, headers: ids, prompt })).stream) parts.push(part)
  return parts
}

for (const engine of ["v2", "v3"] as const) {
  for (const [name, ids] of [
    ["host ids", { "x-session-affinity": "conversation", "x-opencode-session-id": "host" }],
    ["an affinity", { "x-session-affinity": "conversation" }],
    ["no id", {}],
  ] as const) test(`${engine}: a result sent through another model object reaches the waiting call, with ${name}`, async () => {
    const h = await heldCallsFixture(engine, ["c1"])
    try {
      await read(h.model, [user("Q")], ids)
      const other = new KiroACPLanguageModel("other", { client: h.client, turns: h.turns, stall: { afterMs: 0 } })
      const resumed = read(other, [user("Q"), calls("c1"), results({ c1: text("R1") })], ids)
      expect((await h.responses.get("c1")).result).toBe("R1")
      h.settle()
      expect((await resumed).at(-1).type).toBe("finish")
      expect(h.prompts).toHaveLength(1)
    } finally { await h.dispose() }
  }, 15_000)

  test(`${engine}: a result of another conversation does not reach the waiting call`, async () => {
    const h = await heldCallsFixture(engine, ["c1"])
    try {
      await h.send([user("Q")])
      const other = new KiroACPLanguageModel("model", { client: h.client, turns: h.turns, stall: { afterMs: 0 } })
      await read(other, [user("Q"), calls("c1"), results({ c1: text("R1") })], { "x-session-affinity": "copy", "x-opencode-session-id": "copy" })
      expect(h.client.getIPCServer()!.hasPendingCall("c1")).toBe(true)
      expect(h.prompts).toHaveLength(2)
      expect(h.prompts[1].sessionId).not.toBe(h.prompts[0].sessionId)
    } finally { await h.dispose() }
  }, 15_000)

  test(`${engine}: a model object is listed only while it holds a turn`, async () => {
    const h = await heldCallsFixture(engine, ["c1"])
    try {
      await h.send([user("Q")])
      const other: any = new KiroACPLanguageModel("model", { client: h.client, turns: h.turns, stall: { afterMs: 0 } })
      const prompt = [user("Q"), calls("c1"), results({ c1: text("R1") })]
      const options = { headers: { "x-session-affinity": "conversation", "x-opencode-session-id": "host" }, prompt }
      expect(other.turnHolder(options)).toBe(h.model)
      const resumed = h.send(prompt)
      await h.responses.get("c1")
      h.settle()
      await resumed
      expect(other.turnHolder(options)).toBe(other)
    } finally { await h.dispose() }
  }, 15_000)

  test(`${engine}: a model switch while a subagent's tool runs keeps the subagent's turn`, async () => {
    const child = { ...headers, "x-opencode-session-id": "ses_child", "x-parent-session-id": "ses_main" }
    const task = [system(), say("child task")], step = { headers: child, tools: hostTools }
    const { prompts, results: sent } = await replayRequests(engine, [
      { ...step, prompt: task, kiro: [{ calls: [{ id: "c1", name: "read", input: { path: "c1" } }] }] },
      { ...step, model: "other", prompt: [...task, assistant(call("c1")), result("c1")], kiro: [{ text: "child done" }] },
    ])
    expect(prompts).toHaveLength(1)
    expect(sent[1]!.parts.filter(part => part.type === "text-delta").map(part => part.delta)).toEqual(["child done"])
  }, 15_000)
}

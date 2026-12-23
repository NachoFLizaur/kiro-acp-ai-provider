import { expect, spyOn, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { assistant, call, headers as main, result, system, tools as hostTools, user } from "./helpers/ordinary-sequences"
import { replayRequests } from "./helpers/request-replay"
import { calls, heldCallsFixture, results, tools, user as say } from "./held-calls-fixture"

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 10))
const headers = { "x-session-affinity": "conversation", "x-opencode-session-id": "host" }
const history = [say("task"), calls("c1"), results({ c1: { type: "text", value: "HOST_RESULT" } })]

/** An ended turn of the first model object, and a second object with other settings for the same client. */
async function switched(parked: boolean, ids: Record<string, string> = headers) {
  const h = await heldCallsFixture("v3", ["c1"]), chosen: string[] = []
  const read = async (model: KiroACPLanguageModel, prompt: any[]) => {
    const parts: any[] = []
    for await (const part of (await model.doStream({ tools, headers: ids, prompt })).stream) parts.push(part)
    return parts
  }
  await read(h.model, [say("task")])
  h.settle(); await tick()
  if (parked) await read(h.model, [say("task"), say("side remark")])
  const other = new KiroACPLanguageModel("other", {
    client: h.client, turns: h.turns, effort: "high", contextWindow: 9_000, stall: { afterMs: 0 }
  })
  const model = spyOn(h.client, "setModel").mockImplementation(async (_, id) => { chosen.push(id) })
  const effort = spyOn(h.client, "setEffort").mockImplementation(async (_, level) => { chosen.push(level); return { success: true, message: "" } })
  return { ...h, other, chosen, read, held: (owner: any) => owner.pendingTurns.size + owner.parkedTurns.size,
    late: () => h.prompts.slice(parked ? 2 : 1).map((prompt: any) => prompt.prompt[0].text as string),
    async dispose() { model.mockRestore(); effort.mockRestore(); await h.dispose() } }
}

for (const parked of [false, true]) for (const extra of [false, true])
  test(`a late result is answered by the model it came through, other request first=${parked}, new message=${extra}`, async () => {
    const h = await switched(parked)
    try {
      const prompt = [...history, ...(extra ? [say("now this")] : [])], parts = await h.read(h.other, prompt)
      expect(h.chosen).toEqual(["other", "high"])
      expect(h.late()).toHaveLength(1)
      expect(h.late()[0]!.split("HOST_RESULT")).toHaveLength(2)
      expect(h.late()[0]!.includes("now this")).toBe(extra)
      expect(parts.at(-1)).toMatchObject({ type: "finish", usage: { raw: { contextWindow: 9_000 } } })
      expect([h.held(h.model), h.held(h.other)]).toEqual([0, 0])
      expect(h.cancelled).toEqual([])
      await h.read(h.other, [...prompt, assistant("done"), say("last")])
      expect(h.late()[1]).toBe("last")
      expect(h.turns.cancel({ sessionId: "host" })).toBe(false)
    } finally { await h.dispose() }
  })

for (const parked of [false, true]) test(`usage of a late result does not name the window of the model it left, other request first=${parked}`, async () => {
  const h = await switched(parked)
  try {
    Object.assign(Reflect.get(h.model, "config"), { contextWindow: 1_000_000 })
    Object.assign(Reflect.get(h.other, "config"), { contextWindow: undefined })
    const parts = await h.read(h.other, history)
    expect(parts.at(-1).usage).toMatchObject({ inputTokens: { total: undefined }, raw: { contextWindow: undefined } })
  } finally { await h.dispose() }
})

for (const parked of [false, true]) test(`a late result survives a failure under the new model, other request first=${parked}`, async () => {
  const h = await switched(parked)
  try {
    const setup = spyOn(h.model as any, "ensureModel").mockRejectedValueOnce(new Error("no model"))
    await expect(h.read(h.other, history)).rejects.toThrow("no model")
    setup.mockRestore()
    expect(h.late()).toEqual([])
    expect(h.held(h.model)).toBe(1)
    // The user picks the first model again.
    await h.read(h.model, history)
    expect(h.chosen).toEqual([])
    expect(h.late()).toHaveLength(1)
    expect(h.late()[0]).toContain("HOST_RESULT")
    expect([h.held(h.model), h.held(h.other)]).toEqual([0, 0])
  } finally { await h.dispose() }
})

test("a turn whose late result failed under another model can still be cancelled", async () => {
  const h = await switched(false)
  try {
    const setup = spyOn(h.model as any, "ensureModel").mockRejectedValueOnce(new Error("no model"))
    await expect(h.read(h.other, history)).rejects.toThrow("no model")
    setup.mockRestore()
    expect(h.turns.cancel({ sessionId: "host" })).toBe(true)
    await h.read(h.other, history)
    expect(h.late()).toEqual([])
    expect(h.held(h.model)).toBe(0)
  } finally { await h.dispose() }
})

test("a session of a request without ids is closed after another model used its late result", async () => {
  const h = await switched(false, {})
  try {
    await h.read(h.other, history)
    expect(h.late()[0]).toContain("HOST_RESULT")
    expect(h.prompts[1].sessionId).toBe(h.prompts[0].sessionId)
    await tick()
    expect(h.processes[0]!.messages.some(m => m.method === "session/close" && m.params.sessionId === h.prompts[0].sessionId)).toBe(true)
  } finally { await h.dispose() }
})

test("an open turn is still finished by the model it started with", async () => {
  const h = await heldCallsFixture("v3", ["c1"]), chosen: string[] = []
  const model = spyOn(h.client, "setModel").mockImplementation(async (_, id) => { chosen.push(id) })
  try {
    await h.send([say("task")])
    const other = new KiroACPLanguageModel("other", { client: h.client, turns: h.turns, stall: { afterMs: 0 } })
    const resumed = (async () => { for await (const _ of (await other.doStream({ tools, headers, prompt: history })).stream) {} })()
    expect((await h.responses.get("c1")).result).toBe("HOST_RESULT")
    h.settle(); await resumed
    expect(chosen).toEqual([])
    expect(h.prompts).toHaveLength(1)
  } finally { model.mockRestore(); await h.dispose() }
})

for (const direct of [false, true]) test(`a subagent's late result is answered by the model it came through, model without a provider=${direct}`, async () => {
  const child = { ...main, "x-opencode-session-id": "ses_child", "x-parent-session-id": "ses_main" }
  const task = [system(), user("child task")], step = { headers: child, tools: hostTools }
  const chosen: string[] = [], set = spyOn((await import("../src/acp-client")).ACPClient.prototype, "setModel")
    .mockImplementation(async (_, id) => { chosen.push(id) })
  try {
    const done = [...task, assistant(call("c1")), result("c1")]
    const { prompts, results: sent } = await replayRequests("v3", [
      { ...step, prompt: task, kiro: [{ calls: [{ id: "c1", name: "read", input: { path: "c1" } }], collecting: true }, { pause: 40 }, { stop: "end_turn" }] },
      { ...step, model: "other", prompt: done, kiro: [{ text: "child done" }] },
      { ...step, model: "other", prompt: [...done, assistant("child done"), user("more")], kiro: [{ text: "ok" }] },
    ], { direct })
    expect(chosen).toEqual(["other", "other"])
    expect(new Set(prompts.map(({ session }) => session)).size).toBe(1)
    expect(prompts[1]!.prompt[0].text).toContain("output of c1")
    expect(prompts[2]!.prompt[0].text).toEndWith("more")
    expect(prompts[2]!.prompt[0].text).not.toContain("output of c1")
    expect(sent.map(({ parts }) => parts.at(-1)?.type)).toEqual(["finish", "finish", "finish"])
  } finally { set.mockRestore() }
}, 15_000)

test("a turn that ends while its result is on the way goes on with the model it came through", async () => {
  const h = await heldCallsFixture("v3", ["c1"]), chosen: string[] = []
  const model = spyOn(h.client, "setModel").mockImplementation(async (_, id) => { chosen.push(id) })
  const steer = spyOn(h.client, "steer").mockImplementation(async () => { h.settle(); await tick(); return false })
  try {
    await h.send([say("task")])
    const other = new KiroACPLanguageModel("other", { client: h.client, turns: h.turns, stall: { afterMs: 0 } })
    for await (const _ of (await other.doStream({ tools, headers, prompt: [...history, say("now this")] })).stream) {}
    expect(chosen).toEqual(["other"])
    expect(h.prompts).toHaveLength(2)
    expect(h.prompts[1].prompt[0].text.split("now this")).toHaveLength(2)
    expect(h.prompts[1].prompt[0].text).toContain("HOST_RESULT")
  } finally { steer.mockRestore(); model.mockRestore(); await h.dispose() }
})

/** What can happen between the end of the turn and its late result. */
const between = ["nothing", "another request", "a failed attempt", "a busy session", "a lost session"] as const

for (const owner of [undefined, "native-a"]) for (const ids of [headers, { "x-session-affinity": "conversation" }, {}] as Record<string, string>[])
  for (const way of between) {
    // Without an affinity or a configured session, no later request goes on with the session.
    if (!owner && !ids["x-session-affinity"] && ["another request", "a busy session"].includes(way)) continue
    test(`a late result stays with its conversation, own session=${owner}, ids=${Object.keys(ids).length}, after ${way}`, async () => {
      const h = await heldCallsFixture("v3", ["c1"]), chosen: string[] = []
      Object.assign(Reflect.get(h.model, "config"), { sessionId: owner })
      const set = spyOn(h.client, "setModel").mockImplementation(async (_, id) => { chosen.push(id) })
      const other = new KiroACPLanguageModel("other", { client: h.client, sessionId: "native-b", turns: h.turns, stall: { afterMs: 0 } })
      const read = async (model: KiroACPLanguageModel, prompt: any[]) => {
        for await (const _ of (await model.doStream({ tools, headers: ids, prompt })).stream) {}
      }
      let finish = () => {}
      try {
        await read(h.model, [say("task")])
        const own = h.prompts[0].sessionId
        if (owner) expect(own).toBe(owner)
        h.settle(); await tick()
        if (way === "another request") await read(h.model, [say("task"), say("side remark")])
        if (way === "a failed attempt") {
          const setup = spyOn(h.model as any, "ensureModel").mockRejectedValueOnce(new Error("no model"))
          await expect(read(other, history)).rejects.toThrow("no model")
          setup.mockRestore()
        }
        if (way === "a busy session") {
          h.next((message, process) => {
            const end = () => process.reply(message.id, { stopReason: "end_turn" })
            if (h.prompts.length === 2) finish = end
            else end()
          })
          await h.model.doStream({ tools, headers: ids, prompt: [say("task"), say("open request")] })
        }
        if (way === "a lost session") {
          h.processes[0]!.notify("session/update", { sessionId: own, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
          await tick()
        }
        chosen.length = 0
        await read(other, history)
        const { sessionId, prompt } = h.prompts.at(-1)
        expect(prompt[0].text.split("HOST_RESULT")).toHaveLength(2)
        expect(chosen).toEqual(["other"])
        const separate = way === "a busy session" || way === "a lost session" ||
          way === "a failed attempt" && !owner && !ids["x-session-affinity"]
        expect(separate ? ![own, "native-b"].includes(sessionId) : sessionId === own).toBe(true)
        finish(); await tick()
        expect(h.prompts.map((sent: any) => sent.sessionId)).not.toContain("native-b")
      } finally { finish(); set.mockRestore(); await h.dispose() }
    })
  }

const hostOnly = { "x-opencode-session-id": "host" }

for (const ids of [{}, hostOnly] as Record<string, string>[]) for (const picked of [false, true])
  test(`a late result without an affinity stays out of a session another conversation opened, ids=${Object.keys(ids).length}, new model=${picked}`, async () => {
    const h = await switched(false, ids)
    try {
      const own = h.prompts[0].sessionId
      const opener = new KiroACPLanguageModel("model", { client: h.client, sessionId: own, turns: h.turns, stall: { afterMs: 0 } })
      for await (const _ of (await opener.doStream({ tools, headers: { "x-opencode-session-id": "second" }, prompt: [say("unrelated")] })).stream) {}
      expect(h.prompts[1].sessionId).toBe(own)
      h.chosen.length = 0
      const parts = await h.read(picked ? h.other : h.model, history)
      expect(h.prompts).toHaveLength(3)
      expect(h.prompts[2].sessionId).not.toBe(own)
      expect(h.prompts[2].prompt[0].text).toContain("task")
      expect(h.prompts[2].prompt[0].text.split("HOST_RESULT")).toHaveLength(2)
      expect(h.chosen).toEqual(picked ? ["other", "high"] : [])
      expect(parts.at(-1)).toMatchObject({ type: "finish", ...(picked ? { usage: { raw: { contextWindow: 9_000 } } } : {}) })
    } finally { await h.dispose() }
  })

test("late results of two turns without an affinity arrive together after others went on with their sessions", async () => {
  const h = await heldCallsFixture("v3", ["c1"])
  const read = async (model: KiroACPLanguageModel, prompt: any[], ids: Record<string, string> = hostOnly) => {
    for await (const _ of (await model.doStream({ tools, headers: ids, prompt })).stream) {}
  }
  try {
    await read(h.model, [say("first task")])
    h.settle(); await tick()
    let second = 0
    h.next((message, process) => {
      if (second) return process.reply(message.id, { stopReason: "end_turn" })
      second = message.id
      h.announce(["c2"], process); void h.hold("c2")
    })
    await read(h.model, [say("first task"), say("second task")])
    h.processes[0]!.reply(second, { stopReason: "end_turn" }); await tick()
    const sessions = h.prompts.map((sent: any) => sent.sessionId)
    expect(new Set(sessions).size).toBe(2)
    for (const sessionId of sessions) await read(
      new KiroACPLanguageModel("model", { client: h.client, sessionId, turns: h.turns, stall: { afterMs: 0 } }),
      [say("unrelated")], { "x-opencode-session-id": "second" })
    await read(h.model, [say("first task"), calls("c1"), results({ c1: { type: "text", value: "RESULT_1" } }),
      say("second task"), calls("c2"), results({ c2: { type: "text", value: "RESULT_2" } })])
    expect(h.prompts).toHaveLength(5)
    expect(sessions).not.toContain(h.prompts[4].sessionId)
    for (const value of ["RESULT_1", "RESULT_2"]) expect(h.prompts[4].prompt[0].text.split(value)).toHaveLength(2)
  } finally { await h.dispose() }
})

test("a subagent's late result runs with the requested model although that one already has a process for it", async () => {
  const child = { ...main, "x-opencode-session-id": "ses_child", "x-parent-session-id": "ses_main" }
  const chosen: string[] = [], set = spyOn((await import("../src/acp-client")).ACPClient.prototype, "setModel")
    .mockImplementation(async (_, id) => { chosen.push(id) })
  const step = (model: string, prompt: any[], kiro: any[]) => ({ headers: child, tools: hostTools, model, prompt: [system(), ...prompt], kiro })
  const task = [user("warm up"), assistant("warm"), user("child task")]
  try {
    const { prompts } = await replayRequests("v3", [
      step("other", task.slice(0, 1), [{ text: "warm" }]),
      step("model", task, [{ calls: [{ id: "c1", name: "read", input: { path: "c1" } }], collecting: true }, { pause: 40 }, { stop: "end_turn" }]),
      step("other", [...task, assistant(call("c1")), result("c1")], [{ text: "child done" }]),
    ])
    expect(prompts).toHaveLength(3)
    expect(prompts[2]!.prompt[0].text).toContain("output of c1")
    expect(chosen).toEqual(["other", "other"])
  } finally { set.mockRestore() }
}, 15_000)

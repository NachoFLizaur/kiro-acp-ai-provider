import { expect, spyOn } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Harness } from "./v3-fixtures"
import { isolatedTests } from "./v3-contract-process"
import { captureContinuationHistory, compatibleContinuation } from "../src/continuation-history"
import { lostTurnFixture } from "./v3-lost-turn-fixture"
import { deadline } from "./v3-call-fixture"

const test = isolatedTests(import.meta.url)
const user = (text: string): any => ({ role: "user", content: [{ type: "text", text }] })
const answer = (text: string): any => ({ role: "assistant", content: [{ type: "text", text }] })
for (const engine of ["v2", "v3"] as const)
  for (const kind of ["matching", "prepare-step", "sliding", "empty-pruned", "summary", "missing-call", "fork", "edited-middle", "reordered"] as const)
    test(`${engine} checks anonymous history: ${kind}`, async () => {
      const h = v3Harness({ engine }),
        model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } }),
        tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]
      const history = [user("older"), answer("older answer"), user("middle"), answer("middle answer"), user("newest query")]
      let ready: ReturnType<typeof spyOn> | undefined, pending: ReturnType<typeof spyOn> | undefined, deliver: ReturnType<typeof spyOn> | undefined
      let id = 0, prompts = 0, originalSession = ""
      h.handle((message, process) => {
        if (message.method !== "session/prompt") return
        if (++prompts > 1) {
          process.notify("session/update", {
            sessionId: message.params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { text: "fork replay" } }
          });
          process.reply(message.id, { stopReason: "end_turn" });
          return true
        }
        id = message.id
        originalSession = message.params.sessionId
        const lane = Reflect.get(model, "sessionToolsFiles").get(message.params.sessionId)
        h.client.getLaneRouter()!.route({ callId: "shared", toolName: "echo", args: { key: "value" }, laneId: lane.filePath, ...(engine === "v3" ? { laneGeneration: lane.generation } : {}) })
        if (engine === "v3") process.notify("session/update", { sessionId: message.params.sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage" } } } })
        return true
      })
      try {
        await h.client.start()
        if (engine === "v2") ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
        pending = spyOn(h.client.getIPCServer()!, "hasPendingCall").mockReturnValue(true)
        for await (const _ of (await model.doStream({ tools, prompt: history })).stream) {}
        deliver = spyOn(h.client.getIPCServer()!, "resolveToolResult").mockImplementation(() => {
          h.processes[0]!.notify("session/update", {
            sessionId: originalSession,
            update: { sessionUpdate: "agent_message_chunk", content: { text: "original output" } }
          });
          h.processes[0]!.reply(id, { stopReason: "end_turn" })
        })
        const retained =
          kind === "matching"
            ? history
            : kind === "prepare-step" || kind === "missing-call"
              ? [history[4]]
              : kind === "sliding"
                ? history.slice(2)
                : kind === "summary"
                  ? [user("summarized conversation")]
                  : kind === "fork"
                    ? [...history.slice(0, 4), user("forked query")]
                    : kind === "edited-middle"
                      ? [history[0], answer("forked answer"), ...history.slice(2)]
                      : kind === "reordered"
                        ? [history[2], history[0], history[4]]
                        : []
        const result = await model.doStream({ tools, prompt: [...retained,
          ...(kind === "missing-call" ? [] : [{ role: "assistant" as const, content: [{ type: "tool-call" as const, toolCallId: "shared", toolName: "echo", input: { key: "value" } }] }]),
          { role: "tool", content: [{ type: "tool-result", toolCallId: "shared", toolName: "echo", output: { type: "text", value: "result" } }] },
          ] })
        for await (const _ of result.stream) {}
        const accepts = ["matching", "prepare-step", "sliding", "empty-pruned", "missing-call"].includes(kind)
        expect(deliver.mock.calls.length).toBe(accepts ? 1 : 0)
        expect(prompts).toBe(accepts ? 1 : 2)
        if (!accepts) expect(result.request?.body).toContain("Earlier tool call: echo")
      } finally { deliver?.mockRestore(); pending?.mockRestore(); ready?.mockRestore(); await h.dispose() }
    })

for (const engine of ["v2", "v3"] as const) test(`${engine} selects a unique pruned owner even when call ids collide`, async () => {
  const h = v3Harness({ engine }), model = new KiroACPLanguageModel("model", { client: h.client })
  try {
    const turns = Reflect.get(model, "pendingTurns") as Map<string, any>
    for (const label of ["first", "second"])
      turns.set(label, {
        pendingToolCalls: new Map([["same", { callId: "same", toolName: "echo", args: {} }]]),
        continuationHistory: captureContinuationHistory([user(`old ${label}`), answer("answer"), user(label)])
      })
    const prompt: any[] = [
      user("first"),
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "same", toolName: "echo", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "same", toolName: "echo", output: { type: "text", value: "result" } }] }
    ]
    expect(Reflect.get(model, "findPendingTurnForResults").call(model, [{ toolCallId: "same" }], { prompt })?.sessionId).toBe("first")
  } finally { await h.dispose() }
})

test("anonymous fingerprints retain a bounded window and preserve full-history proof", () => {
  const history = [...Array.from({ length: 5000 }, (_, index) => user(`message ${index}`)), user("newest")]
  const saved = captureContinuationHistory(history)!
  expect(saved.hashes).toHaveLength(4096)
  const call = { callId: "call", toolName: "echo", args: {} }, calls = new Map([["call", call]])
  const pair: any[] = [
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "call", toolName: "echo", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "call", toolName: "echo", output: { type: "text", value: "result" } }] }
  ]
  expect(compatibleContinuation(saved, [...history, ...pair], calls, ["call"])).toBe(true)
  expect(compatibleContinuation(saved, [...history.slice(-3), ...pair], calls, ["call"])).toBe(true)
  expect(compatibleContinuation(saved, [history[0]!, history.at(-1)!, ...pair], calls, ["call"])).toBe(false)
})

test("an already recorded parallel result cannot change while its sibling is pending", () => {
  const calls = new Map(["a", "b"].map(id => [id, { callId: id, toolName: "echo", args: {} }]))
  const call: any = { role: "assistant", content: ["a", "b"].map(id => ({ type: "tool-call", toolCallId: id, toolName: "echo", input: {} })) }
  const result = (id: string, value: string): any => ({ role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName: "echo", output: { type: "text", value } }] })
  const history = [user("query"), call, result("a", "original")], saved = captureContinuationHistory(history)!
  expect(compatibleContinuation(saved, [...history, result("b", "new")], calls, ["a", "b"])).toBe(true)
  expect(compatibleContinuation(saved, [history[0], call, result("a", "fork"), result("b", "new")], calls, ["a", "b"])).toBe(false)
})

test("a fingerprinted assistant text and parallel-call batch resumes its remaining result", () => {
  const calls = new Map(["a", "b"].map(id => [id, { callId: id, toolName: "echo", args: { id } }]))
  const batch: any = { role: "assistant", content: [{ type: "text", text: "Checking both." }, ...["a", "b"].map(id => ({ type: "tool-call", toolCallId: id, toolName: "echo", input: { id } }))] }
  const result = (id: string): any => ({ role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName: "echo", output: { type: "text", value: id } }] })
  const history = [user("query"), batch, result("a")], saved = captureContinuationHistory(history)!
  expect(compatibleContinuation(saved, [...history, result("b")], calls, ["a", "b"])).toBe(true)
  expect(compatibleContinuation(saved, [...history, result("b")], calls, ["b"])).toBe(true)
})

test("an unchanged sibling batch stays selectable when steering repeats only its earlier result", async () => {
  const h = v3Harness(), model = new KiroACPLanguageModel("model", { client: h.client })
  try {
    const calls = new Map(["a", "b"].map(id => [id, { callId: id, toolName: "echo", args: { id } }]))
    const batch: any = { role: "assistant", content: ["a", "b"].map(id => ({ type: "tool-call", toolCallId: id, toolName: "echo", input: { id } })) }
    const result: any = { role: "tool", content: [{ type: "tool-result", toolCallId: "a", toolName: "echo", output: { type: "text", value: "a" } }] }
    const history = [user("query"), batch, result], state = { pendingToolCalls: calls, continuationHistory: captureContinuationHistory(history) }
    Reflect.get(model, "pendingTurns").set("original", state)
    const prompt = [...history, user("new steering request")]
    expect(compatibleContinuation(state.continuationHistory, prompt, calls, ["a"])).toBe(true)
    expect(Reflect.get(model, "findPendingTurnForResults").call(model, [{ toolCallId: "a" }], { prompt })).toEqual({ sessionId: "original", state })
  } finally { await h.dispose() }
})

test("fingerprinted batch exceptions still validate non-result siblings and recorded tool parts", () => {
  const query = user("query"), call = (id: string): any => ({ type: "tool-call", toolCallId: id, toolName: "echo", input: { id } })
  const batch: any = { role: "assistant", content: [{ type: "text", text: "Checking both." }, call("a"), call("b")] }
  const result = (id: string, value = id): any => ({ role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName: "echo", output: { type: "text", value } }] })
  const calls = new Map(["a", "b"].map(id => [id, { callId: id, toolName: "echo", args: { id } }]))
  const history = [query, batch, result("a")], saved = captureContinuationHistory(history)!
  expect(compatibleContinuation(saved, [...history, user("steer")], calls, ["a"])).toBe(true)
  expect(compatibleContinuation(saved, history, new Map([["a", calls.get("a")!]]), ["a"])).toBe(false)
  const renamed = new Map(calls); renamed.set("b", { ...calls.get("b")!, toolName: "other" })
  expect(compatibleContinuation(saved, history, renamed, ["a"])).toBe(false)
  const changed = new Map(calls); changed.set("b", { ...calls.get("b")!, args: { id: "changed" } })
  expect(compatibleContinuation(saved, history, changed, ["a"])).toBe(false)
  expect(compatibleContinuation(saved, [...history, result("a", "fork")], calls, ["a"])).toBe(false)
  expect(compatibleContinuation(saved, [...history, result("b"), result("b")], calls, ["a"])).toBe(false)
  const duplicate = [query, { ...batch, content: [...batch.content, call("b")] }, result("a")]
  expect(compatibleContinuation(captureContinuationHistory(duplicate), duplicate, calls, ["a"])).toBe(false)
  const reversed = [query, result("b"), batch, result("a")]
  expect(compatibleContinuation(captureContinuationHistory(reversed), reversed, calls, ["a"])).toBe(false)
})

test("a recorded text-bearing batch resumes the original IPC call and callback instead of replaying", async () => {
  const h = v3Harness(), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  const tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }], requests = new Map<string, Promise<Response>>()
  let previous = "", promptId = 0, firstDrain: Promise<void> | undefined
  h.handle((message, process) => {
    if (message.method !== "session/prompt" || previous) return
    previous = message.params.sessionId; promptId = message.id
    const lane = Reflect.get(model, "sessionToolsFiles").get(previous), binding = Reflect.get(h.client, "sessionMcpEntries").get(previous)[0], server = h.client.getIPCServer()!
    process.notify("session/update", { sessionId: previous, update: { sessionUpdate: "agent_message_chunk", content: { text: "Checking both." } } })
    for (const id of ["a", "b"]) {
      process.notify("session/update", {
        sessionId: previous,
        update: { sessionUpdate: "tool_call", toolCallId: `native-${id}`, toolName: "echo", rawInput: { id }, _meta: { kiro: { serverName: binding.name } } }
      })
      requests.set(
        id,
        fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, {
          method: "POST",
          headers: { authorization: `Bearer ${server.getSecret()}` },
          body: JSON.stringify({ callId: id, toolName: "echo", args: { id }, laneId: lane.filePath, laneGeneration: lane.generation })
        })
      )
    }
    process.notify("session/update", { sessionId: previous, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage" } } } })
    return true
  })
  let delivery: ReturnType<typeof spyOn> | undefined, callback: ReturnType<typeof spyOn> | undefined
  try {
    const query = user("query"),
      batch: any = { role: "assistant", content: [{ type: "text", text: "Checking both." }, ...["a", "b"].map(id => ({ type: "tool-call", toolCallId: id, toolName: "echo", input: { id } }))] }
    const result = (id: string): any => ({ role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName: "echo", output: { type: "text", value: id } }] })
    const first: any[] = []
    for await (const part of (await model.doStream({ tools, prompt: [query] })).stream) first.push(part)
    expect(first.filter(part => part.type === "tool-call").map(part => part.toolCallId)).toEqual(["a", "b"])
    const server = h.client.getIPCServer()!, state = Reflect.get(model, "pendingTurns").get(previous), promptPromise = state.promptPromise
    const history = [query, batch, result("a")], partial = await model.doStream({ tools, prompt: history })
    firstDrain = (async () => { for await (const _ of partial.stream) {} })()
    expect(await (await deadline(requests.get("a")!)).json()).toMatchObject({ status: "success", result: "a" })
    expect(server.hasPendingCall("b")).toBe(true)
    const callbacks = Reflect.get(h.client, "promptCallbacks"), retainedCallback = callbacks.get(previous), prompt = [...history, result("b")]
    expect(Reflect.get(model, "findPendingTurnForResults").call(model, [{ toolCallId: "a" }, { toolCallId: "b" }], { prompt })?.sessionId).toBe(previous)
    expect(callbacks.get(previous)).toBe(retainedCallback)
    const resolve = server.resolveToolResult.bind(server)
    callback = spyOn(h.client, "setPromptCallback")
    delivery = spyOn(server, "resolveToolResult").mockImplementation(request => {
      if (request.callId === "b") expect(callbacks.get(previous)).toBe(callback!.mock.calls.at(-1)![1])
      resolve(request)
      if (request.callId === "b") h.processes[0]!.reply(promptId, { stopReason: "end_turn" })
    })
    const resumed = await model.doStream({ tools, prompt })
    expect(resumed.request?.body).toBe("[tool result resumption]")
    expect(callback.mock.calls.map(([sessionId]) => sessionId)).toEqual([previous])
    expect(state.promptPromise).toBe(promptPromise)
    for await (const _ of resumed.stream) {}
    await firstDrain
    expect(await (await deadline(requests.get("b")!)).json()).toMatchObject({ status: "success", result: "b" })
    expect(h.processes.flatMap(process => process.messages).filter(message => message.method === "session/prompt")).toHaveLength(1)
  } finally {
    delivery?.mockRestore(); callback?.mockRestore(); await h.dispose(); await firstDrain?.catch(() => {}); await Promise.all([...requests.values()].map(request => request.catch(() => {})))
  }
})

test("the newest query anchor survives eviction from the bounded message window", () => {
  const query = user("newest query"), history = [query, ...Array.from({ length: 4096 }, (_, i) => answer(`answer ${i}`))]
  const saved = captureContinuationHistory(history)!, calls = new Map([["call", { callId: "call", toolName: "echo", args: {} }]])
  const pair: any[] = [
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "call", toolName: "echo", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "call", toolName: "echo", output: { type: "text", value: "result" } }] }
  ]
  expect(compatibleContinuation(saved, [query, ...pair], calls, ["call"])).toBe(true)
  expect(compatibleContinuation(saved, [history.at(-1)!, query, ...pair], calls, ["call"])).toBe(false)
})

for (const engine of ["v2", "v3"] as const) test(`${engine} an isolated replacement cannot borrow recorded current-batch overlap`, async () => {
  const h = v3Harness({ engine }), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  const tools = [{ type: "function" as const, name: "echo", inputSchema: {} }], requests = new Map<string, Promise<Response>>()
  let sid = "", promptId = 0, firstDrain: Promise<void> | undefined, ready: ReturnType<typeof spyOn> | undefined, deliver: ReturnType<typeof spyOn> | undefined
  h.handle((message, process) => {
    if (message.method !== "session/prompt" || sid) return
    sid = message.params.sessionId; promptId = message.id
    const lane = Reflect.get(model, "sessionToolsFiles").get(sid), own = Reflect.get(h.client, "sessionMcpEntries").get(sid)[0].name, server = h.client.getIPCServer()!
    for (const id of ["a", "b"]) {
      process.notify("session/update", { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: `native-${id}`, toolName: "echo", rawInput: { id }, _meta: { kiro: { serverName: own } } } })
      requests.set(
        id,
        fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, {
          method: "POST",
          headers: { authorization: `Bearer ${server.getSecret()}` },
          body: JSON.stringify({ callId: id, toolName: "echo", args: { id }, laneId: lane.filePath, ...(engine === "v3" ? { laneGeneration: lane.generation } : {}) })
        })
      )
    }
    if (engine === "v3") process.notify("session/update", { sessionId: sid, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage" } } } })
    return true
  })
  try {
    await h.client.start(); if (engine === "v2") ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
    const query = user("original query"), batch: any = { role: "assistant", content: ["a", "b"].map(id => ({ type: "tool-call", toolCallId: id, toolName: "echo", input: { id } })) }
    const result = (id: string): any => ({ role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName: "echo", output: { type: "text", value: id } }] })
    for await (const _ of (await model.doStream({ tools, prompt: [query] })).stream) {}
    const partial = await model.doStream({ tools, prompt: [query, batch, result("a")] })
    firstDrain = (async () => { for await (const _ of partial.stream) {} })(); void firstDrain.catch(() => {})
    expect(await (await deadline(requests.get("a")!)).json()).toMatchObject({ status: "success", result: "a" })
    const owner = Reflect.get(model, "pendingTurns").get(sid), server = h.client.getIPCServer()!, original = server.resolveToolResult.bind(server)
    expect(server.hasPendingCall("b")).toBe(true)
    deliver = spyOn(server, "resolveToolResult").mockImplementation(request => { original(request); if (request.callId === "b") h.processes[0]!.reply(promptId, { stopReason: "end_turn" }) })
    const replayed = await model.doStream({ tools, prompt: [user("isolated replacement summary"), batch, result("a"), result("b")] })
    for await (const _ of replayed.stream) {}
    expect(replayed.request?.body).toContain("Earlier tool call: echo")
    expect(replayed.request?.body).toContain("isolated replacement summary")
    expect(deliver).not.toHaveBeenCalled()
    expect(owner.promptAbort.signal.aborted).toBe(true)
    expect(await (await deadline(requests.get("b")!)).json()).toMatchObject({ status: "error", code: "TOOL_CANCELLED" })
    await deadline(owner.promptPromise.catch(() => {})); await deadline(firstDrain.catch(() => {}))
    expect(server.getPendingCount()).toBe(0)
    expect(Reflect.get(model, "pendingTurns").has(sid)).toBe(false)
    expect(Reflect.get(h.client, "promptCallbacks").has(sid)).toBe(false)
    const sessions = h.processes.flatMap(process => process.messages).filter(message => message.method === "session/prompt").map(message => message.params.sessionId)
    expect(sessions).toHaveLength(2); expect(sessions[1]).not.toBe(sid)
  } finally { deliver?.mockRestore(); ready?.mockRestore(); await h.dispose(); await firstDrain?.catch(() => {}); await Promise.all([...requests.values()].map(request => request.catch(() => {}))) }
})

test("a call id recorded with two different results stays contradicted for every later continuation", () => {
  const calls = new Map([["a", { callId: "a", toolName: "echo", args: {} }]])
  const call: any = { role: "assistant", content: ["a", "b"].map(id => ({ type: "tool-call", toolCallId: id, toolName: "echo", input: {} })) }
  const result = (id: string, value: string): any => ({ role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName: "echo", output: { type: "text", value } }] })
  const saved = captureContinuationHistory([user("query"), call, result("b", "first"), result("b", "second")])!
  expect(compatibleContinuation(saved, [user("query"), call, result("b", "second"), result("a", "new")], calls, ["a"])).toBe(false)
  expect(compatibleContinuation(saved, [user("query"), call, result("b", "first"), result("a", "new")], calls, ["a"])).toBe(false)
})

test("an anonymous turn whose history could not be fingerprinted is never resumed", () => {
  const ids = Array.from({ length: 4097 }, (_, i) => `c${i}`)
  const history: any[] = [user("query"), { role: "assistant", content: ids.map(id => ({ type: "tool-call", toolCallId: id, toolName: "echo", input: {} })) }]
  expect(captureContinuationHistory(history)).toBeUndefined()
  const calls = new Map([["c0", { callId: "c0", toolName: "echo", args: {} }]])
  const result: any = { role: "tool", content: [{ type: "tool-result", toolCallId: "c0", toolName: "echo", output: { type: "text", value: "r" } }] }
  expect(compatibleContinuation(captureContinuationHistory(history), [...history, result], calls, ["c0"])).toBe(false)
})

test("a result whose tool name differs from the pending call is refused", () => {
  const calls = new Map([["call", { callId: "call", toolName: "echo", args: {} }]])
  const history = [user("query")], saved = captureContinuationHistory(history)!
  const pair = (name: string): any[] => [
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "call", toolName: name, input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "call", toolName: name, output: { type: "text", value: "r" } }] }
  ]
  expect(compatibleContinuation(saved, [...history, ...pair("echo")], calls, ["call"])).toBe(true)
  expect(compatibleContinuation(saved, [...history, ...pair("write")], calls, ["call"])).toBe(false)
})

test("pending continuation arguments and call-before-result ordering are ownership proof", () => {
  const history = [user("query")], saved = captureContinuationHistory(history)!
  const calls = new Map([["call", { callId: "call", toolName: "echo", args: { path: "original" } }]])
  const call = (path: string): any => ({ role: "assistant", content: [{ type: "tool-call", toolCallId: "call", toolName: "echo", input: { path } }] })
  const result: any = { role: "tool", content: [{ type: "tool-result", toolCallId: "call", toolName: "echo", output: { type: "text", value: "ok" } }] }
  expect(compatibleContinuation(saved, [...history, call("original"), result], calls, ["call"])).toBe(true)
  expect(compatibleContinuation(saved, [...history, call("different"), result], calls, ["call"])).toBe(false)
  expect(compatibleContinuation(saved, [...history, result, call("original")], calls, ["call"])).toBe(false)
})

test("pruned empty history and a retained newest query can resume a result without its call wrapper", () => {
  const query = user("query"), saved = captureContinuationHistory([query])!
  const calls = new Map([["call", { callId: "call", toolName: "echo", args: {} }]])
  const result: any = { role: "tool", content: [{ type: "tool-result", toolCallId: "call", toolName: "echo", output: { type: "text", value: "ok" } }] }
  expect(compatibleContinuation(saved, [result], calls, ["call"])).toBe(true)
  expect(compatibleContinuation(saved, [query, result], calls, ["call"])).toBe(true)
})

test("a result-name alias is allowed only with an authentic call in a recognized media handoff", () => {
  const query = user("query"), saved = captureContinuationHistory([query])!
  const calls = new Map([["call", { callId: "call", toolName: "echo", args: {} }]])
  const call: any = { role: "assistant", content: [{ type: "tool-call", toolCallId: "call", toolName: "echo", input: {} }] }
  const result: any = { role: "tool", content: [{ type: "tool-result", toolCallId: "call", toolName: "display-name", output: { type: "text", value: "ok" } }] }
  const media: any = { role: "user", content: [{ type: "text", text: "Attached media from tool result:" }, { type: "file", data: "image", mediaType: "image/png" }] }
  expect(compatibleContinuation(saved, [query, call, result], calls, ["call"])).toBe(false)
  expect(compatibleContinuation(saved, [query, call, result, media], calls, ["call"], new Set([3]))).toBe(true)
  expect(compatibleContinuation(saved, [query, result, media], calls, ["call"], new Set([2]))).toBe(false)
  const older: any = { role: "tool", content: [{ type: "tool-result", toolCallId: "older", toolName: "echo", output: { type: "text", value: "old" } }] }
  expect(compatibleContinuation(saved, [query, older, media, call, result], calls, ["call"], new Set([2]))).toBe(false)
})

test("known messages retained after the result boundary must still be ordered", () => {
  const history = [user("older"), answer("answer"), user("query")], saved = captureContinuationHistory(history)!
  const calls = new Map([["call", { callId: "call", toolName: "echo", args: {} }]])
  const pair: any[] = [
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "call", toolName: "echo", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "call", toolName: "echo", output: { type: "text", value: "ok" } }] }
  ]
  expect(compatibleContinuation(saved, [history[2]!, ...pair], calls, ["call"])).toBe(true)
  expect(compatibleContinuation(saved, [history[2]!, ...pair, history[0]!, history[1]!], calls, ["call"])).toBe(false)
})

test("a leading authentic pair cannot hide contradictory retained conversation history", () => {
  const history = [user("older"), answer("old answer"), user("query")], saved = captureContinuationHistory(history)!
  const calls = new Map([["call", { callId: "call", toolName: "echo", args: {} }]])
  const pair: any[] = [
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "call", toolName: "echo", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "call", toolName: "echo", output: { type: "text", value: "ok" } }] }
  ]
  expect(compatibleContinuation(saved, [...pair, history[0], answer("forked answer"), history[2]], calls, ["call"])).toBe(false)
  expect(compatibleContinuation(saved, [...pair, ...history], calls, ["call"])).toBe(false)
  expect(compatibleContinuation(saved, [...pair, history[2]], calls, ["call"])).toBe(false)
  expect(compatibleContinuation(saved, pair, calls, ["call"])).toBe(true)
  expect(compatibleContinuation(saved, [history[2], ...pair], calls, ["call"])).toBe(true)
  expect(compatibleContinuation(saved, [user("replacement summary"), ...pair], calls, ["call"])).toBe(false)
  expect(compatibleContinuation(saved, [...pair, user("new steering request")], calls, ["call"])).toBe(true)
  expect(compatibleContinuation(saved, [...history, ...pair, user("new steering request")], calls, ["call"])).toBe(true)
})

test("pair-first retained history neither resolves original IPC nor replaces the owner callback", async () => {
  const history = [user("older"), answer("old answer"), user("query")], h = await lostTurnFixture({}, undefined, history)
  h.handle((message, process) => {
    if (message.method === "_session/steer") { process.reply(message.id, { queued: true }); return true }
  })
  try {
    const server = h.client.getIPCServer()!, owner = Reflect.get(h.model, "pendingTurns").get(h.previous), callbacks = Reflect.get(h.client, "promptCallbacks"), callback = callbacks.get(h.previous)
    expect(server.hasPendingCall("host-call")).toBe(true)
    expect(callback).toBeFunction()
    const resolve = server.resolveToolResult.bind(server)
    const resolved = spyOn(server, "resolveToolResult").mockImplementation(request => { resolve(request); h.processes[0]!.reply(h.promptId, { stopReason: "end_turn" }) })
    try {
      const prompt = [...h.history.slice(-2), history[0], answer("forked answer"), history[2]]
      const result = await h.model.doStream({ tools: h.tools, prompt })
      for await (const _ of result.stream) {}
      expect(resolved).not.toHaveBeenCalled()
      expect(server.hasPendingCall("host-call")).toBe(false)
      expect(Reflect.get(h.model, "pendingTurns").has(h.previous)).toBe(false)
      expect(owner.promptAbort.signal.aborted).toBe(true)
      expect(callbacks.has(h.previous)).toBe(false)
      expect(result.request?.body).toContain("Earlier tool call: echo")
      expect(h.processes.flatMap(process => process.messages).filter(message => message.method === "session/prompt").at(-1)?.params.sessionId).not.toBe(h.previous)
    } finally { resolved.mockRestore() }
  } finally { await h.dispose() }
})

test("an anonymous fork cannot reload its configured source session", async () => {
  const h = await lostTurnFixture({})
  try {
    Reflect.get(h.model, "config").sessionId = h.previous
    const original = Reflect.get(h.model, "pendingTurns").get(h.previous)
    const fork = structuredClone(h.history)
    fork[1].content[0].input = { key: "forked" }
    const result = await h.model.doStream({ tools: h.tools, prompt: fork })
    for await (const _ of result.stream) {}
    expect(result.request?.body).toContain("Earlier tool call: echo")
    expect(Reflect.get(h.model, "pendingTurns").get(h.previous)).toBe(original)
    expect(original.promptAbort.signal.aborted).toBe(false)
    expect(h.client.getIPCServer()!.hasPendingCall("host-call")).toBe(true)
    expect(h.processes.flatMap(process => process.messages).filter(message => message.method === "session/prompt").at(-1)?.params.sessionId).not.toBe(h.previous)
  } finally { await h.dispose() }
})

for (const olderOutput of ["HOST_RESULT", "r [truncated]", ""])
  test(
    olderOutput === "HOST_RESULT"
      ? "anonymous proof advances to include an accepted earlier tool round"
      : `anonymous next tool round resumes after settled output becomes ${JSON.stringify(olderOutput)}`,
    async () => {
      const h = await lostTurnFixture({})
      let second: Promise<Response> | undefined, delivery: ReturnType<typeof spyOn> | undefined
      try {
        const firstResume = h.model.doStream({ tools: h.tools, prompt: h.history })
        await h.held()
        const server = h.client.getIPCServer()!, lane = Reflect.get(h.model, "sessionToolsFiles").get(h.previous)
        second = fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, {
          method: "POST",
          headers: { authorization: `Bearer ${server.getSecret()}` },
          body: JSON.stringify({ callId: "second", toolName: "echo", args: {}, laneId: lane.filePath, laneGeneration: lane.generation })
        })
        h.processes[0]!.notify("session/update", { sessionId: h.previous, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage" } } } })
        for await (const _ of (await deadline(firstResume)).stream) {}
        const owner = Reflect.get(h.model, "pendingTurns").get(h.previous)
        expect(owner.pendingToolCalls.has("host-call")).toBe(false)
        const continued = structuredClone(h.history)
        continued[2].content[0].output.value = olderOutput
        continued.push(
          { role: "assistant", content: [{ type: "tool-call", toolCallId: "second", toolName: "echo", input: {} }] },
          { role: "tool", content: [{ type: "tool-result", toolCallId: "second", toolName: "echo", output: { type: "text", value: "second result" } }] }
        )
        const original = server.resolveToolResult.bind(server)
        delivery = spyOn(server, "resolveToolResult").mockImplementation(request => {
          original(request)
          if (request.callId === "second") h.processes[0]!.reply(h.promptId, { stopReason: "end_turn" })
        })
        const result = await h.model.doStream({ tools: h.tools, prompt: continued })
        for await (const _ of result.stream) {}
        expect(server.hasPendingCall("second")).toBe(false)
        expect(result.request?.body).toBe("[tool result resumption]")
        expect(delivery.mock.calls.map(([request]) => request.callId)).toEqual(["second"])
        expect(owner.promptAbort.signal.aborted).toBe(false)
        expect(h.processes.flatMap(proc => proc.messages).filter(message => message.method === "session/prompt").map(message => message.params.sessionId)).toEqual([h.previous])
        expect(await (await second).json()).toMatchObject({ status: "success", result: "second result" })
      } finally { delivery?.mockRestore(); await h.dispose(); await second?.catch(() => {}) }
    })

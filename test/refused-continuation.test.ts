import { expect, spyOn } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Harness } from "./v3-fixtures"
import { isolatedTests } from "./v3-contract-process"
import { deadline } from "./v3-call-fixture"
import { TurnRegistry } from "../src/turn-registry"
import { captureContinuationHistory } from "../src/continuation-history"

const test = isolatedTests(import.meta.url)
test("ambiguous anonymous result ids never retire the first incompatible owner", async () => {
  const h = v3Harness(), model = new KiroACPLanguageModel("model", { client: h.client }), user = (text: string): any => ({ role: "user", content: [{ type: "text", text }] })
  const owners = [0, 1].map(index => ({
    sessionId: `owner-${index}`,
    promptAbort: new AbortController(),
    pendingToolCalls: new Map([["a", { callId: "a", toolName: "echo", args: {} }]]),
    continuationHistory: captureContinuationHistory([user("old"), user("query")])
  }))
  for (const owner of owners) Reflect.get(model, "pendingTurns").set(owner.sessionId, owner)
  try {
    const prompt: any[] = [
      user("old"),
      user("fork"),
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "a", toolName: "echo", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "a", toolName: "echo", output: { type: "text", value: "r" } }] }
    ]
    for await (const _ of (await model.doStream({ prompt })).stream) {}
    expect(owners.map(owner => owner.promptAbort.signal.aborted)).toEqual([false, false])
    for (const owner of owners) expect(Reflect.get(model, "pendingTurns").get(owner.sessionId)).toBe(owner)
  } finally { await h.dispose() }
})
for (const engine of ["v2", "v3"] as const)
  for (const kind of ["name", "arguments", "host", ...(engine === "v2" ? ["discard" as const] : [])] as const)
    test(
      kind === "discard" ? "legacy session-local discard clears its bridge calls and caches" : `${engine} identity-invalid or foreign-host results cannot cancel an anonymous batch: ${kind}`,
      async () => {
        const cancelled: string[] = [], h = v3Harness({ engine, onToolCallCancelled: id => { cancelled.push(id) } }), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
        const tools = [{ type: "function" as const, name: "echo", inputSchema: {} }], user = (text: string): any => ({ role: "user", content: [{ type: "text", text }] }), requests: Promise<Response>[] = []
        let sid = "", ready: ReturnType<typeof spyOn> | undefined
        h.handle((message, child) => {
          if (message.method !== "session/prompt" || sid) return
          sid = message.params.sessionId
          const lane = Reflect.get(model, "sessionToolsFiles").get(sid), server = h.client.getIPCServer()!, own = Reflect.get(h.client, "sessionMcpEntries").get(sid)[0].name
          for (const id of ["a", "b"]) {
            child.notify("session/update", { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: `native-${id}`, toolName: "echo", rawInput: { id }, _meta: { kiro: { serverName: own } } } })
            requests.push(
              fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, {
                method: "POST",
                headers: { authorization: `Bearer ${server.getSecret()}` },
                body: JSON.stringify({ callId: id, toolName: "echo", args: { id }, laneId: lane.filePath, ...(engine === "v3" ? { laneGeneration: lane.generation } : {}) })
              })
            )
          }
          if (engine === "v3") child.notify("session/update", { sessionId: sid, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage" } } } })
          return true
        })
        try {
          await h.client.start(); if (engine === "v2") ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
          for await (const _ of (await model.doStream({ tools, headers: kind === "host" ? { "x-opencode-session-id": "owner-A" } : undefined, prompt: [user("old"), user("query")] })).stream) {}
          const owner = Reflect.get(model, "pendingTurns").get(sid), callback = Reflect.get(h.client, "promptCallbacks").get(sid)
          if (kind === "discard") {
            Reflect.get(h.client, "metadata").set(sid, { credits: 1 })
            h.client.discardCancelledPrompt(sid)
            expect(h.client.getIPCServer()!.hasPendingCall("a")).toBe(false)
            expect(h.client.getIPCServer()!.hasPendingCall("b")).toBe(false)
            expect(h.client.getMetadata(sid)).toBeUndefined()
            expect(Reflect.get(h.client, "promptCallbacks").has(sid)).toBe(false)
            for (const request of requests) expect(await (await deadline(request)).json()).toMatchObject({ status: "error", code: "TOOL_CANCELLED" })
            await deadline(owner.promptPromise.catch(() => {}))
            return
          }
          const candidate: any[] = [
            user("old"),
            user("fork"),
            { role: "assistant", content: [{ type: "tool-call", toolCallId: "a", toolName: "echo", input: { id: kind === "arguments" ? "forged" : "a" } }] },
            { role: "tool", content: [{ type: "tool-result", toolCallId: "a", toolName: kind === "name" ? "other" : "echo", output: { type: "text", value: "forged" } }] }
          ]
          const result = await model.doStream({ tools, headers: kind === "host" ? { "x-opencode-session-id": "owner-B" } : undefined, prompt: candidate })
          for await (const _ of result.stream) {}
          expect(owner.promptAbort.signal.aborted).toBe(false)
          expect(h.client.getIPCServer()!.hasPendingCall("a")).toBe(true); expect(h.client.getIPCServer()!.hasPendingCall("b")).toBe(true)
          expect(Reflect.get(model, "pendingTurns").get(sid)).toBe(owner); expect(Reflect.get(h.client, "promptCallbacks").get(sid)).toBe(callback)
          expect(cancelled).toEqual([])
          expect(h.processes[0]!.messages.some(message => message.method === "session/cancel" && message.params.sessionId === sid)).toBe(false)
        } finally { ready?.mockRestore(); await h.dispose(); await Promise.all(requests.map(request => request.catch(() => {}))) }
      })
for (const engine of ["v2", "v3"] as const)
  for (const shape of ["fork", "truncated", "cleared", "isolated-summary", "edited-query-only", "empty-pair", "empty-result-only", "identical", "overlap-summary"] as const)
    test(
      ["fork", "isolated-summary", "edited-query-only", "overlap-summary"].includes(shape)
        ? `${engine} retires the only refused anonymous owner without settling its result: ${shape}`
        : ["truncated", "cleared"].includes(shape)
          ? `${engine} resumes its original anonymous owner with ${shape} settled output`
          : `${engine} resumes approved anonymous pruning shape: ${shape}`,
      async () => {
        const h = v3Harness({ engine }), registry = new TurnRegistry(), model = new KiroACPLanguageModel("model", { client: h.client, turns: registry, stall: { afterMs: 0 } })
        const tools = [{ type: "function" as const, name: "echo", inputSchema: {} }]
        const user = (text: string): any => ({ role: "user", content: [{ type: "text", text }] })
        const olderResult = (value: string): any => ({ role: "tool", content: [{ type: "tool-result", toolCallId: "older", toolName: "echo", output: { type: "text", value } }] })
        const history = [user("old"), { role: "assistant", content: [{ type: "tool-call", toolCallId: "older", toolName: "echo", input: {} }] }, olderResult("r"), user("query")]
        const refuses = ["fork", "isolated-summary", "edited-query-only", "overlap-summary"].includes(shape)
        let previous = "", promptId = 0, request: Promise<Response> | undefined, ready: ReturnType<typeof spyOn> | undefined, deliver: ReturnType<typeof spyOn> | undefined
        let discard: ReturnType<typeof spyOn> | undefined
        h.handle((message, proc) => {
          if (message.method !== "session/prompt" || previous) return
          previous = message.params.sessionId
          promptId = message.id
          const lane = Reflect.get(model, "sessionToolsFiles").get(previous), server = h.client.getIPCServer()!
          request = fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, {
            method: "POST",
            headers: { authorization: `Bearer ${server.getSecret()}` },
            body: JSON.stringify({ callId: "pending", toolName: "echo", args: {}, laneId: lane.filePath, ...(engine === "v3" ? { laneGeneration: lane.generation } : {}) })
          })
          return true
        })
        try {
          await h.client.start()
          if (engine === "v2") ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
          for await (const _ of (await model.doStream({ tools, prompt: history as any })).stream) {}
          const owner = Reflect.get(model, "pendingTurns").get(previous)
          registry.track(owner.promptAbort, "tracked-owner", () => {})
          Reflect.get(h.client, "metadata").set(previous, { credits: 1 })
          if (engine === "v2") {
            const original = h.client.discardCancelledPrompt.bind(h.client)
            discard = spyOn(h.client, "discardCancelledPrompt").mockImplementation(sessionId => {
              expect(Reflect.get(registry, "turns").has(owner.promptAbort)).toBe(false)
              original(sessionId)
            })
          }
          const prefix =
            shape === "fork"
              ? [user("old"), user("fork")]
              : shape === "isolated-summary"
                ? [user("replacement summary")]
                : shape === "edited-query-only"
                  ? [user("query edited")]
                  : shape === "empty-pair" || shape === "empty-result-only"
                    ? []
                    : shape === "identical"
                      ? structuredClone(history)
                      : shape === "overlap-summary"
                        ? [user("summary"), history[3]]
                        : [history[0], history[1], olderResult(shape === "truncated" ? "r [truncated]" : ""), history[3]]
          const server = h.client.getIPCServer()!, original = server.resolveToolResult.bind(server)
          deliver = spyOn(server, "resolveToolResult").mockImplementation(request => { original(request); h.processes[0]!.reply(promptId, { stopReason: "end_turn" }) })
          const result = await model.doStream({
            tools,
            prompt: [
              ...prefix,
              ...(shape === "empty-result-only" ? [] : [{ role: "assistant", content: [{ type: "tool-call", toolCallId: "pending", toolName: "echo", input: {} }] }]),
              { role: "tool", content: [{ type: "tool-result", toolCallId: "pending", toolName: "echo", output: { type: "text", value: "wrong" } }] }
            ] as any
          })
          for await (const _ of result.stream) {}
          if (!refuses) {
            expect(result.request?.body).toBe("[tool result resumption]")
            expect(await (await deadline(request!)).json()).toMatchObject({ status: "success", result: "wrong" })
            expect(owner.promptAbort.signal.aborted).toBe(false)
            expect(deliver).toHaveBeenCalledTimes(1)
            expect(h.processes.flatMap(proc => proc.messages).filter(message => message.method === "session/prompt").map(message => message.params.sessionId)).toEqual([previous])
            expect(h.processes[0]!.messages.some(message => message.method === "session/cancel" && message.params.sessionId === previous)).toBe(false)
            return
          }
          expect(result.request?.body).toContain("Earlier tool call: echo")
          expect(deliver).not.toHaveBeenCalled()
          if (shape !== "fork") expect(result.request?.body).toContain(shape === "isolated-summary" ? "replacement summary" : shape === "overlap-summary" ? "summary" : "query edited")
          const promptSessions = h.processes.flatMap(proc => proc.messages).filter(message => message.method === "session/prompt").map(message => message.params.sessionId)
          expect(promptSessions).toHaveLength(2)
          expect(promptSessions[1]).not.toBe(previous)
          expect(await (await deadline(request!)).json()).toMatchObject({ status: "error", code: "TOOL_CANCELLED" })
          expect(owner.promptAbort.signal.aborted).toBe(true)
          await deadline(owner.promptPromise.catch(() => {}))
          expect(h.client.getIPCServer()!.getPendingCount()).toBe(0)
          expect(Reflect.get(model, "pendingTurns").has(previous)).toBe(false)
          expect(registry.cancel({ sessionId: "tracked-owner" })).toBe(false)
          expect(Reflect.get(registry, "turns").size).toBe(0)
          expect(h.client.getMetadata(previous)).toBeUndefined()
          expect(Reflect.get(h.client, "promptCallbacks").has(previous)).toBe(false)
          expect([...Reflect.get(h.client, "pending").values()].some((entry: any) => entry.sessionId === previous)).toBe(false)
          expect(h.processes[0]!.messages.some(message => message.method === "session/cancel" && message.params.sessionId === previous)).toBe(true)
        } finally { deliver?.mockRestore(); discard?.mockRestore(); ready?.mockRestore(); await h.dispose(); await request?.catch(() => {}) }
      })

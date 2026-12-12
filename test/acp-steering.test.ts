import { describe, expect, mock, test } from "bun:test"
import { ACPClient, KiroACPError, steeringInjectedContent, type SessionUpdate } from "../src/acp-client"

describe("steering requests", () => {
  for (const response of [{ queued: true }, { queued: true, messageId: "m1" }, { queued: false }, {}, null, { queued: "true" }]) {
    test(`requires an explicit queued acknowledgement: ${JSON.stringify(response)}`, async () => {
      const client = new ACPClient({ cwd: "." })
      const send = mock(async () => response)
      ;(client as any).sendRequest = send
      expect(await client.steer("session", "user text")).toBe(response?.queued === true)
      expect(send.mock.calls).toEqual([["_session/steer", { sessionId: "session", message: "user text" }, 10_000]])
    })
  }

  test("clears queued messages for the requested session", async () => {
    const client = new ACPClient({ cwd: "." })
    const send = mock(async () => ({ cleared: true }))
    ;(client as any).sendRequest = send
    await client.clearSteers("session")
    expect(send.mock.calls).toEqual([["_session/steer/clear", { sessionId: "session" }, 10_000]])
  })

  for (const code of [-32601, -32602, -32603]) {
    for (const method of ["steer", "clearSteers"] as const) {
      test(`${method} preserves protocol error ${code} without stopping the client`, async () => {
        const client = new ACPClient({ cwd: "." })
        ;(client as any).running = true
        ;(client as any).process = { stdin: { writable: true, write: (line: string) => {
          const request = JSON.parse(line)
          ;(client as any).handleLine(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code, message: "rejected" } }))
        } } }
        const pending = client[method]("session", "text")
        await expect(pending).rejects.toBeInstanceOf(KiroACPError)
        await expect(pending).rejects.toMatchObject({ code, message: "rejected" })
        expect(client.isRunning()).toBe(true)
      })
    }
  }
})

describe("steering notifications", () => {
  test("can unsubscribe an injection listener", () => {
    const listener = mock(() => {})
    const client = new ACPClient({ cwd: "." })
    const unsubscribe = client.onSteeringInjected(listener)
    expect(typeof unsubscribe).toBe("function")
    unsubscribe()
    ;(client as any).handleLine(JSON.stringify({ jsonrpc: "2.0", method: "session/update",
      params: { sessionId: "session", update: { sessionUpdate: "AgentExecutionSteeringInjected", content: "continue" } } }))
    expect(listener).not.toHaveBeenCalled()
  })

  for (const [method, updates] of [
    ["_kiro.dev/session/update", [
      { sessionUpdate: "AgentExecutionUserMessageQueued", messageId: "m1", content: "exact text" },
      { sessionUpdate: "AgentExecutionSteeringInjected", messageId: "m1", content: "exact text" },
      { sessionUpdate: "AgentExecutionUserMessageCleared", messageIds: ["m1"] },
    ]],
    ["session/update", ["steering_queued", "steering_injected", "steering_cleared"].map(kind => ({
      sessionUpdate: "session_info_update", _meta: { kiro: { kind, messageId: "m1", content: "exact text" } },
    }))],
  ] as Array<[string, SessionUpdate[]]>) {
    test(`forwards queued, injected and cleared updates from ${method}`, () => {
      const onUpdate = mock(() => {})
      const callback = mock(() => {})
      const client = new ACPClient({ cwd: ".", onUpdate })
      client.setPromptCallback("session", callback)
      for (const update of updates) {
        ;(client as any).handleLine(JSON.stringify({ jsonrpc: "2.0", method, params: { sessionId: "session", update } }))
      }
      expect(callback.mock.calls).toEqual(updates.map(update => [update]))
      expect(onUpdate.mock.calls).toEqual(updates.map(update => ["session", update]))
      expect(updates.map(steeringInjectedContent)).toEqual([undefined, "exact text", undefined])
    })
  }

  test("ignores incomplete and unrelated updates", () => {
    for (const update of [
      { sessionUpdate: "AgentExecutionSteeringInjected", content: {} },
      { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "steering_injected" } } },
      { sessionUpdate: "agent_message_chunk", content: { text: "exact text" } },
    ]) expect(steeringInjectedContent(update)).toBeUndefined()
  })
})

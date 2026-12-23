import { expect, test } from "bun:test"
import { answered, cancelledPromptFixture, chat } from "./cancelled-prompt-fixture"
import { assistant, echo, engines, sessionFixture, turn, user } from "./session-choice-fixture"
import { until } from "./unread-calls-fixture"
import { deadline } from "./v3-call-fixture"

for (const engine of engines) test(`${engine} ends an aborted stream although Kiro never answers the cancel`, async () => {
  const h = sessionFixture(engine), abort = new AbortController(), reason = new Error("stopped")
  h.handle((m, p) => {
    if (m.method === "session/prompt")
      p.notify("session/update", {
        sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "partial" } }
      })
    return m.method === "session/prompt" || m.method === "session/cancel"
  })
  try {
    const options: any = { tools: echo, prompt: [user("hi")], abortSignal: abort.signal, headers: chat }
    const { stream } = await h.model().doStream(options)
    const parts: any[] = []
    const ended = (async () => { for await (const part of stream) parts.push(part) })()
    await Bun.sleep(20)
    abort.abort(reason)
    await deadline(ended, 4000)
    expect(parts.map(part => part.type)).toEqual(["stream-start", "text-start", "text-delta", "text-end", "error"])
    expect(parts.at(-1).error.message).toBe("Request was cancelled by user")
    const { sessionId } = h.prompts()[0]!.params
    expect(h.messages().some(m => m.method === "session/close" && m.params.sessionId === sessionId)).toBe(false)
  } finally { await h.dispose() }
}, 10_000)

for (const engine of engines) test(`${engine} still waits for the cancelled prompt after its stream ended`, async () => {
  const h = cancelledPromptFixture(engine), model = h.model()
  try {
    await deadline(h.interrupted(model, chat, "signal"), 4000)
    const next = answered(model, chat, [user("first"), assistant("partial"), user("second")])
    await Bun.sleep(50)
    expect(h.prompts).toHaveLength(1)
    h.end()
    expect(await deadline(next)).toBe("new")
    expect(h.prompts.map(prompt => prompt.sessionId)).toEqual(Array(2).fill(h.prompts[0]!.sessionId))
    expect(h.prompts[1]!.text).toBe("second")
  } finally { await h.dispose() }
}, 10_000)

for (const engine of engines) test(`${engine} does not run beside a continuation whose cancel is unanswered`, async () => {
  const h = cancelledPromptFixture(engine), model = h.model(), abort = new AbortController()
  const call = { role: "assistant", content: [{ type: "tool-call", toolCallId: "held", toolName: "echo", input: {} }] }
  const result = {
    role: "tool",
    content: [{ type: "tool-result", toolCallId: "held", toolName: "echo", output: { type: "text", value: "done" } }]
  }
  const history: any[] = [user("first"), call, result]
  try {
    const first = turn(model, { headers: chat, prompt: [user("first")] })
    await until(() => h.prompts.length === 1)
    void h.call(model, "held", h.prompts[0]!.sessionId)
    expect((await deadline(first, 4000)).error).toBeUndefined()
    const resumed = turn(model, { headers: chat, prompt: history, abortSignal: abort.signal })
    await Bun.sleep(20)
    abort.abort()
    expect((await deadline(resumed, 4000)).error.message).toBe("Request was cancelled by user")
    const next = answered(model, chat, [...history, user("second")])
    await Bun.sleep(50)
    expect(h.prompts).toHaveLength(1)
    h.end()
    expect(await deadline(next)).toBe("new")
    expect(h.prompts[1]!.sessionId).toBe(h.prompts[0]!.sessionId)
  } finally { await h.dispose() }
}, 10_000)

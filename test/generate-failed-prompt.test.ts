import { expect, test } from "bun:test"
import { KiroACPError } from "../src/acp-client"
import { echo, engines, sessionFixture, user } from "./session-choice-fixture"
import { deadline } from "./v3-call-fixture"

const outcome = (work: PromiseLike<unknown>) => deadline(Promise.resolve(work).then(value => ({ value }), error => ({ error })))
const say = (process: any, sessionId: string, text: string) => process.notify("session/update", {
  sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text } }
})

for (const engine of engines) test(`${engine} rejects doGenerate with the error of a failed prompt`, async () => {
  const h = sessionFixture(engine)
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    say(p, m.params.sessionId, "partial")
    p.error(m.id, -32000, "Model overloaded")
    return true
  })
  try {
    const result: any = await outcome(h.model().doGenerate({ prompt: [user("hi")] } as any))
    expect(result.error).toBeInstanceOf(Error)
    expect(result.error.message).toContain("Model overloaded")
  } finally { await h.dispose() }
})

for (const engine of engines) test(`${engine} keeps the type and data of an error that ends the stream`, async () => {
  const h = sessionFixture(engine), model = h.model(), failure = new KiroACPError("refused", -1, { reason: "test-reason" })
  Reflect.set(model, "doStreamInner", async () => ({
    stream: new ReadableStream({
      start(controller) {
        controller.enqueue({ type: "error", error: failure })
        controller.enqueue({ type: "finish", finishReason: { unified: "error", raw: "session-unsafe" }, usage: {} })
        controller.close()
      }
    })
  }))
  try {
    expect((await outcome(model.doGenerate({ prompt: [user("hi")] } as any)) as any).error).toBe(failure)
  } finally { await h.dispose() }
})

for (const engine of engines) for (const when of ["before", "during"] as const)
  test(`${engine} rejects doGenerate with the abort reason when aborted ${when} the prompt`, async () => {
    const h = sessionFixture(engine), abort = new AbortController(), reason = new Error("stopped by the caller")
    let prompt: any
    h.handle((m, p) => {
      if (m.method === "session/prompt") {
        prompt = m
        say(p, m.params.sessionId, "partial")
        queueMicrotask(() => abort.abort(reason))
        return true
      }
      if (m.method === "session/cancel" && prompt) { p.reply(prompt.id, { stopReason: "cancelled" }); return true }
    })
    if (when === "before") abort.abort(reason)
    try {
      const result: any = await outcome(h.model().doGenerate({ prompt: [user("hi")], abortSignal: abort.signal } as any))
      expect(result.error).toBe(reason)
    } finally { await h.dispose() }
  })

for (const engine of engines) test(`${engine} still returns a finished answer from doGenerate`, async () => {
  const h = sessionFixture(engine)
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    say(p, m.params.sessionId, "answer")
    p.reply(m.id, { stopReason: "end_turn" })
    return true
  })
  try {
    const result = await deadline(Promise.resolve(h.model().doGenerate({ tools: echo, prompt: [user("hi")] } as any)))
    expect(result.content).toMatchObject([{ type: "text", text: "answer" }])
    expect(result.finishReason.unified).toBe("stop")
  } finally { await h.dispose() }
})

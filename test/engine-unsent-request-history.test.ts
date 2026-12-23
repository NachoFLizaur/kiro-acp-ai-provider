import { expect, spyOn, test } from "bun:test"
import { KiroACPError } from "../src/acp-client"
import { withConversationLocks } from "../src/conversation-lock"
import { assistant, call, reasoning, result, user } from "./helpers/ordinary-sequences"
import { affinity, echo, engines, sessionFixture, turn } from "./session-choice-fixture"

type Fixture = ReturnType<typeof sessionFixture>
type Send = (options?: object) => Promise<{ error?: any }>

const headers = affinity("chat", { "x-opencode-session-id": "chat" })
const first = [user("one"), assistant("answer one")]

/** Ways in which a request ends before Kiro gets it. */
const failures: Record<string, (h: Fixture, model: any, send: Send) => Promise<unknown>> = {
  "interrupted before it started": (_h, _model, send) => send({ abortSignal: AbortSignal.abort() }),
  "interrupted while another request held the conversation": async (h, _model, send) => {
    const abort = new AbortController()
    let release!: () => void
    const held = withConversationLocks(h.client, ["affinity:chat"], () => new Promise<void>(resolve => { release = resolve }))
    const waiting = send({ abortSignal: abort.signal })
    await Bun.sleep(5)
    abort.abort()
    await waiting
    release()
    await held
  },
  "interrupted during set-up": async (_h, model, send) => {
    const abort = new AbortController()
    const setup = spyOn(model, "ensureEffort").mockImplementationOnce(async () => { abort.abort() })
    try { await send({ abortSignal: abort.signal }) } finally { setup.mockRestore() }
  },
  "refused for its model": async (_h, model, send) => {
    const setup = spyOn(model, "ensureModel").mockRejectedValueOnce(new Error("unknown model"))
    try { await send() } finally { setup.mockRestore() }
  },
  "sent while kiro-cli could not start": async (h, _model, send) => {
    const start = spyOn(h.client, "withEnsureClientLock").mockRejectedValueOnce(new Error("spawn failed"))
    try { await send() } finally { start.mockRestore() }
  },
  "whose model switch Kiro refused": async (h, model, send) => {
    const execute = spyOn(h.client, "executeCommand").mockResolvedValueOnce({ success: false, message: "Unknown model" })
    const option = spyOn(h.client, "setConfigOption" as any).mockRejectedValueOnce(new Error("Unknown model"))
    const setup = spyOn(model, "ensureModel").mockImplementationOnce((session: any) => h.client.setModel(session.sessionId, "other"))
    try { await send() } finally { execute.mockRestore(); option.mockRestore(); setup.mockRestore() }
  },
  "refused by the transport": async (h, _model, send) => {
    const prompt = spyOn(h.client, "prompt").mockRejectedValueOnce(new Error("not written"))
    try { await send() } finally { prompt.mockRestore() }
  },
}

/** What a host may store as the answer to a request that failed. */
const stored: Record<string, any[]> = {
  "no answer": [],
  "an empty answer": [assistant()],
  "a partial answer": [assistant("partial")],
  "an error text": [assistant("Error: the request failed")],
  "only reasoning": [assistant(reasoning("hm"))],
  "an aborted tool call": [assistant(call("gone")), result("gone", "Tool execution aborted", "read", "error-text")],
}

for (const engine of engines) for (const checked of [false, true]) for (const [failure, fail] of Object.entries(failures))
  test(`${engine}: a request ${failure} is not taken for someone else's exchange, provider check=${checked}`, async () => {
    for (const restart of [false, true]) for (const [name, answer] of Object.entries(stored)) {
      const h = sessionFixture(engine), model = h.model(checked ? { affinityPrompts: new Map() } : {})
      try {
        await turn(model, { headers, prompt: first.slice(0, 1) })
        const failed = [...first, user("never sent")]
        await fail(h, model, options => turn(model, { headers, prompt: failed, ...options }))
        expect(h.prompts()).toHaveLength(1)
        if (restart) await h.client.stop()
        const client = restart ? h.client.clone() : h.client
        const ready = spyOn(client, "waitForSessionTools").mockResolvedValue(true)
        const next = restart ? h.model({ client }) : model
        try {
          expect((await turn(next, { headers, prompt: [...failed, ...answer, user("next")] })).error).toBeUndefined()
          const { sessionId, prompt } = h.prompts().at(-1)!.params
          expect({ name, restart, sessionId, prompt }).toEqual({ name, restart, sessionId: h.prompts()[0]!.params.sessionId,
            prompt: [{ type: "text", text: answer.length ? "next" : "never sent\n\n---\n\nnext" }] })
        } finally { ready.mockRestore(); if (restart) await client.stop() }
      } finally { await h.dispose() }
    }
  }, 30_000)

for (const engine of engines) for (const [name, fail] of [
  ["before its prompt", (h: Fixture) => spyOn(h.client, "withEnsureClientLock").mockRejectedValueOnce(new Error("failed"))],
  ["during its prompt", (h: Fixture) => spyOn(h.client, "prompt").mockImplementationOnce(async function (this: any, options: any) {
    options.onUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "partial" } })
    throw new KiroACPError("failed", -32000, { reason: "overloaded" })
  })],
] as const) test(`${engine}: a generated answer that failed ${name} is not taken for someone else's exchange`, async () => {
  const h = sessionFixture(engine), model = h.model({ affinityPrompts: new Map() })
  try {
    await turn(model, { headers, prompt: first.slice(0, 1) })
    const failed = [...first, user("failed")], broken = fail(h)
    await expect(model.doGenerate({ tools: echo, headers, prompt: failed } as any)).rejects.toThrow("failed")
    broken.mockRestore()
    expect((await turn(model, { headers, prompt: [...failed, assistant("partial"), user("next")] })).body).toBe("next")
  } finally { await h.dispose() }
})

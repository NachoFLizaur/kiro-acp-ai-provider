import { expect, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { hashPromptMessages } from "../src/session-affinity"
import { loadClearBoundary, loadPersistedSession } from "../src/session-storage"
import { createKiroAcp } from "../src/kiro-acp-provider"
import { v3Harness } from "./v3-fixtures"

const tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]
const headers = { "x-session-affinity": "conversation" }
const user = (text: string): any => ({ role: "user", content: [{ type: "text", text }] })
const answer = (text: string): any => ({ role: "assistant", content: [{ type: "text", text }] })

for (const affinity of [true, false]) test(`repeating the first message after a clear keeps the later turns in a replay, affinity=${affinity}`, async () => {
  const h = v3Harness(), provider = createKiroAcp({ cwd: h.cwd, engine: "v3", agent: "code", stall: { afterMs: 0 } })
  try {
    const history = [user("BEFORE CLEAR")]
    let previous = ""
    if (affinity) {
      for await (const _ of (await provider("model").doStream({ tools, headers, prompt: history })).stream) {}
      previous = loadPersistedSession(h.cwd, "conversation")!.kiroSessionId
    } else {
      await h.client.start()
      previous = (await h.client.createSession()).sessionId
    }
    const client = affinity ? provider.getClient() : h.client
    const cleared = (await client.executeCommand(previous, "clear")).data!.sessionId as string
    const model = affinity ? provider("model") : new KiroACPLanguageModel("model", { client, sessionId: previous, stall: { afterMs: 0 } })
    const ask = async () => {
      const result = await model.doStream({ tools, headers: affinity ? headers : undefined, prompt: history })
      for await (const part of result.stream) expect(part.type).not.toBe("error")
      return result.request?.body as string
    }
    history.push(answer("OLD ANSWER"), user("continue"))
    await ask()
    const boundary = affinity ? loadClearBoundary(h.cwd, "conversation") : client.getClearPrefix(cleared)
    expect(boundary).toEqual({ prefix: hashPromptMessages(history.slice(0, 2)), start: hashPromptMessages([history[2]!])[0] })
    history.push(answer("LATER ANSWER"), user("continue"))
    h.processes.at(-1)!.notify("session/update", { sessionId: cleared, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
    const body = await ask()
    expect(body).toContain("LATER ANSWER")
    expect(body).not.toContain("BEFORE CLEAR")
    expect(body).not.toContain("OLD ANSWER")
  } finally { await provider.shutdown(); await h.dispose() }
})

test("a second clear between interception and the locked prompt still hides the turns before it", async () => {
  const h = v3Harness(), provider = createKiroAcp({ cwd: h.cwd, engine: "v3", agent: "code", stall: { afterMs: 0 } })
  try {
    const history = [user("BEFORE CLEAR")], model = provider("model")
    for await (const _ of (await model.doStream({ tools, headers, prompt: history })).stream) {}
    const previous = loadPersistedSession(h.cwd, "conversation")!.kiroSessionId
    await provider.getClient().executeCommand(previous, "clear")
    history.push(answer("OLD ANSWER"), user("BETWEEN CLEARS"))
    for await (const _ of (await model.doStream({ tools, headers, prompt: history })).stream) {}
    history.push(answer("MIDDLE ANSWER"), user("NEWEST"))
    const intercepted = Reflect.get(model, "interceptOptions").call(model, { tools, headers, prompt: history })
    expect(JSON.stringify(intercepted.prompt)).toContain("BETWEEN CLEARS")
    const latest = (await provider.getClient().executeCommand(previous, "clear")).data!.sessionId as string
    const result = await Reflect.get(model, "doStreamInner").call(model, intercepted)
    for await (const _ of result.stream) {}
    expect(h.processes.at(-1)!.messages.filter(message => message.method === "session/prompt").at(-1).params.sessionId).toBe(latest)
    expect(result.request?.body).toContain("NEWEST")
    expect(result.request?.body).not.toContain("BETWEEN CLEARS")
  } finally { await provider.shutdown(); await h.dispose() }
})

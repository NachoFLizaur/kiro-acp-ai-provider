import { expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { loadPersistedSession } from "../src/session-storage"
import { deadline } from "./v3-call-fixture"
import { affinity, assistant, sessionFixture, turn, user } from "./session-choice-fixture"
import { v3ConfigOptions } from "./v3-fixtures"

const settle = () => new Promise<void>(resolve => setImmediate(resolve))
const prompt = [user("Q1"), assistant("A1"), user("Q2")]

/** Hold session/load until the test answers it. */
function holdLoad(h: ReturnType<typeof sessionFixture>) {
  let announce!: () => void, pending: any
  const entered = new Promise<void>(resolve => { announce = resolve })
  h.handle((m, p) => {
    if (m.method !== "session/load" || pending) return
    pending = { m, p }; announce(); return true
  })
  return {
    entered,
    finish() {
      const { m, p } = pending, { sessionId, mcpServers } = m.params, mode = m.params._meta.kiro.modeId
      p.notify("_kiro/tools/didChange", { sessionId, tags: mcpServers.map((s: any) => ({ tag: `@${s.name}/echo`, source: "mcp" })) })
      p.reply(m.id, { sessionId, modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }, ...v3ConfigOptions()] })
    },
    fail() { pending.p.error(pending.m.id, -32000, "not found") },
  }
}

for (const kind of ["saved", "explicit"] as const) for (const next of ["before", "after"] as const)
  test(`cancelling the load of a ${kind} session keeps it for a request made ${next} the load finishes`, async () => {
    const h = sessionFixture("v3"), load = holdLoad(h), abort = new AbortController()
    if (kind === "saved") h.save("wanted", "chat")
    const model = h.model(kind === "explicit" ? { sessionId: "wanted" } : {})
    try {
      const cancelled = turn(model, { headers: affinity("chat"), prompt, abortSignal: abort.signal })
      await deadline(load.entered)
      abort.abort()
      expect((await deadline(cancelled, 500)).error.message).toBe("Request was cancelled by user")
      if (next === "after") { load.finish(); await settle() }
      const resumed = turn(model, { headers: affinity("chat"), prompt })
      if (next === "before") { await settle(); load.finish() }
      expect((await deadline(resumed)).error).toBeUndefined()
      expect(h.log()).toEqual(["load:wanted", "prompt:wanted"])
      expect(h.messages().some(m => m.method === "session/close" && m.params.sessionId === "wanted")).toBe(false)
      expect(loadPersistedSession(h.cwd, "chat")?.kiroSessionId).toBe("wanted")
      const path = h.client.getSessionToolsFilePath("wanted")!
      expect(JSON.parse(readFileSync(path, "utf8")).tools.map((tool: any) => tool.name)).toEqual(["echo"])
      expect([...Reflect.get(h.client, "sessionToolsFiles")]).toEqual([path])
    } finally { await h.dispose() }
  })

for (const stage of ["close", "load"] as const) for (const next of ["before", "after"] as const)
  test(`cancelling the ${stage} that adds a bridge keeps the session for a request made ${next} it finishes`, async () => {
    const h = sessionFixture("v3"), abort = new AbortController(), model = h.model({ sessionId: "wanted" }), headers = affinity("chat")
    try {
      await turn(model, { headers, tools: undefined, prompt: [user("Q1")] })
      const load = holdLoad(h)
      let finish = load.finish, entered = load.entered
      if (stage === "close") {
        let announce!: () => void
        entered = new Promise<void>(resolve => { announce = resolve })
        h.handle((m, p) => {
          if (m.method !== "session/close" || m.params.sessionId !== "wanted") return
          finish = () => { h.handle(() => false); p.loaded.delete("wanted"); p.reply(m.id, {}) }
          announce(); return true
        })
      }
      const cancelled = turn(model, { headers, prompt, abortSignal: abort.signal })
      await deadline(entered)
      abort.abort()
      expect((await deadline(cancelled, 500)).error.message).toBe("Request was cancelled by user")
      if (next === "after") { finish(); await settle(); await settle() }
      const resumed = turn(model, { headers, prompt })
      if (next === "before") { await settle(); finish() }
      expect((await deadline(resumed)).body).toBe("Q2")
      expect(h.log()).toEqual(["load:wanted", "prompt:wanted", "load:wanted", "prompt:wanted"])
      expect(h.messages().filter(m => m.method === "session/close" && m.params.sessionId === "wanted")).toHaveLength(1)
      expect(loadPersistedSession(h.cwd, "chat")?.kiroSessionId).toBe("wanted")
      expect(h.client.sessionUsable("wanted", "tool")).toBe(true)
    } finally { await h.dispose() }
  })

test("a load that fails after its caller cancelled is replaced by the next request", async () => {
  const h = sessionFixture("v3"), load = holdLoad(h), abort = new AbortController()
  h.save("wanted", "chat")
  const model = h.model()
  try {
    const cancelled = turn(model, { headers: affinity("chat"), prompt, abortSignal: abort.signal })
    await deadline(load.entered)
    abort.abort()
    await deadline(cancelled, 500)
    const files = [...Reflect.get(h.client, "sessionToolsFiles")] as string[]
    load.fail()
    await settle()
    for (const file of files) expect(existsSync(file)).toBe(false)
    const next = await turn(model, { headers: affinity("chat"), prompt })
    expect(next.error).toBeUndefined()
    expect(next.body).toContain("A1")
    expect(h.log().filter(entry => entry.startsWith("load"))).toEqual(["load:wanted"])
  } finally { await h.dispose() }
})

test("a cancellation that arrives as the load succeeds does not retire the session", async () => {
  const h = sessionFixture("v3"), abort = new AbortController()
  h.save("wanted", "chat")
  const model = h.model(), load = h.client.loadSession.bind(h.client)
  h.client.loadSession = async (...args) => { const session = await load(...args); abort.abort(); return session }
  try {
    const cancelled = await turn(model, { headers: affinity("chat"), prompt, abortSignal: abort.signal })
    expect(cancelled.error.message).toBe("Request was cancelled by user")
    await settle()
    expect(loadPersistedSession(h.cwd, "chat")?.kiroSessionId).toBe("wanted")
    expect((await turn(model, { headers: affinity("chat"), prompt })).error).toBeUndefined()
    expect(h.log()).toEqual(["load:wanted", "prompt:wanted"])
  } finally { await h.dispose() }
})

for (const stage of ["startup", "model"] as const) test(`cancelling set-up of a bound session during ${stage} preserves its bridge`, async () => {
  const h = sessionFixture("v3"), abort = new AbortController(), model = h.model()
  try {
    await turn(model, { headers: affinity("chat"), prompt: [user("Q1")] })
    const id = h.prompts()[0].params.sessionId, path = h.client.getSessionToolsFilePath(id)!
    const before = readFileSync(path, "utf8"), entry = Reflect.get(model, "sessionToolsFiles").get(id)
    const other = [{ type: "function" as const, name: "other", inputSchema: { type: "object" as const } }]
    const name = stage === "startup" ? "ensureClient" : "ensureModel", original = Reflect.get(model, name)
    Reflect.set(model, name, async function (this: any, ...args: any[]) { await original.apply(this, args); abort.abort() })
    const cancelled = await turn(model, { headers: affinity("chat"), tools: other, prompt, abortSignal: abort.signal })
    Reflect.set(model, name, original)
    expect(cancelled.error.message).toBe("Request was cancelled by user")
    expect(h.client.getResidentSession(id)?.sessionId).toBe(id)
    expect(readFileSync(path, "utf8")).toBe(before)
    expect(Reflect.get(model, "sessionToolsFiles").get(id)).toEqual(entry)
    expect(Reflect.get(h.client, "v3Sessions").get(id).bridgeGeneration).toBe(JSON.parse(before).laneGeneration)
    const next = await turn(model, { headers: affinity("chat"), prompt })
    expect(next.error).toBeUndefined()
    expect(next.body).not.toContain("A1")
    expect(h.prompts().map(m => m.params.sessionId)).toEqual([id, id])
  } finally { await h.dispose() }
})

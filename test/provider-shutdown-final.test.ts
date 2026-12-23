import { expect, spyOn, test } from "bun:test"
import { ACPClient, KiroACPConnectionError } from "../src/acp-client"
import type { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { subClientsChanged } from "../src/subclient-lifecycle"
import { affinity, engines, sessionFixture, turn, user } from "./session-choice-fixture"

const failure = (run: () => unknown) => Promise.resolve().then(run).then(() => undefined, error => error)
const ticks = async (count: number) => { while (count--) await new Promise(setImmediate) }

for (const engine of engines) {
  function fixture() {
    const h = sessionFixture(engine), ready = spyOn(ACPClient.prototype, "waitForSessionTools").mockResolvedValue(true)
    return { ...h, provider: h.provider(), async dispose() { ready.mockRestore(); await h.dispose() } }
  }

  test(`${engine}: shutdown tells every kiro-cli at once, whatever a subagent does`, async () => {
    const h = fixture(), model = h.provider("model") as unknown as KiroACPLanguageModel
    try {
      expect((await turn(model, { headers: affinity("chat"), prompt: [user("hello")] })).error).toBeUndefined()
      expect((await turn(model, { headers: { "x-session-affinity": "title" }, tools: undefined, prompt: [user("title")] })).error).toBeUndefined()
      let release = () => {}
      const client = { getIPCServer: () => null, stop: () => new Promise<void>(resolve => { release = resolve }) }
      Reflect.get(model, "subClients").set("child", { client, model: { pendingTurns: new Map(), parkedTurns: new Map(), config: {} }, timer: null, openStreams: 0 })
      subClientsChanged(model, true)
      const open = h.log().find(entry => entry.startsWith("prompt:"))!.slice(7), ended = new Set()
      for (const process of h.processes) process.stdin.once("finish", () => { ended.add(process) })
      let done = false
      const shutdown = h.provider.shutdown().then(() => { done = true })
      await ticks(5)
      if (engine === "v3") expect(h.messages().some(m => m.method === "session/close" && m.params.sessionId === open)).toBe(true)
      expect(ended.size).toBe(h.processes.length)
      await ticks(5)
      expect(done).toBe(false)
      release()
      await shutdown
    } finally { await h.dispose() }
  })

  test(`${engine}: every parallel shutdown waits for the subagents too`, async () => {
    const h = fixture(), model = h.provider("model") as unknown as KiroACPLanguageModel, done: number[] = []
    let release = () => {}, stops = 0
    const client = { getIPCServer: () => null, stop: () => new Promise<void>(resolve => { stops++; release = resolve }) }
    Reflect.get(model, "subClients").set("child", { client, model: { pendingTurns: new Map(), parkedTurns: new Map(), config: {} }, timer: null, openStreams: 0 })
    subClientsChanged(model, true)
    try {
      const calls = [0, 1].map(call => h.provider.shutdown().then(() => { done.push(call) }))
      await Bun.sleep(30)
      expect(done).toEqual([])
      release()
      await Promise.all(calls)
      await h.provider.shutdown()
      expect(stops).toBe(1)
    } finally { release(); await h.dispose() }
  })

  test(`${engine}: a kiro-cli that cannot be stopped does not cut the wait for the others short`, async () => {
    const h = fixture(), model = h.provider("model") as unknown as KiroACPLanguageModel, seen: string[] = []
    const stop = spyOn(h.provider.getClient(), "stop").mockRejectedValueOnce(new Error("not stopped"))
    let release = () => {}
    const client = { getIPCServer: () => null, stop: () => new Promise<void>(resolve => { release = resolve }) }
    Reflect.get(model, "subClients").set("child", { client, model: { pendingTurns: new Map(), parkedTurns: new Map(), config: {} }, timer: null, openStreams: 0 })
    subClientsChanged(model, true)
    try {
      const calls = [0, 1].map(() => h.provider.shutdown().then(() => { seen.push("stopped") }, error => { seen.push(error.message) }))
      await Bun.sleep(30)
      expect(seen).toEqual([])
      release()
      await Promise.all(calls)
      expect(seen).toEqual(["not stopped", "not stopped"])
    } finally { release(); stop.mockRestore(); await h.dispose() }
  })

  test(`${engine}: nothing of a provider starts kiro-cli again after its shutdown`, async () => {
    const h = fixture(), model = h.provider("model"), clone = h.provider.getClient().clone()
    try {
      expect((await turn(model, { headers: affinity("chat"), prompt: [user("hello")] })).error).toBeUndefined()
      await h.provider.shutdown()
      await h.provider.shutdown()
      const started = h.processes.length
      const refused = [
        ...await Promise.all([
          { headers: affinity("chat"), prompt: [user("again")] },
          { headers: affinity("title"), tools: undefined, prompt: [user("title")] },
          { headers: { "x-session-affinity": "child", "x-parent-session-id": "chat" }, prompt: [user("child")] },
        ].map(async options => (await turn(model, options)).error)),
        await failure(() => h.provider.getClient().start()),
        await failure(() => h.provider.getClient().clone()),
        await failure(() => clone.start()),
      ]
      for (const error of refused) {
        expect(error).toBeInstanceOf(KiroACPConnectionError)
        expect(error.message).toContain("shut down")
      }
      expect(h.processes).toHaveLength(started)
      // A client of the host's own stays restartable.
      await h.client.start(); await h.client.stop(); await h.client.start()
    } finally { await clone.stop(); await h.dispose() }
  })

  test(`${engine}: a message that waits for a cancelled prompt does not start kiro-cli after a shutdown`, async () => {
    const h = fixture(), model = h.provider("model"), abort = new AbortController(), headers = affinity("chat")
    h.handle(m => ["session/prompt", "session/cancel"].includes(m.method))
    try {
      const first = turn(model, { headers, prompt: [user("first")], abortSignal: abort.signal })
      while (!h.prompts().length) await ticks(1)
      await ticks(2)
      abort.abort()
      await ticks(2)
      const next = turn(model, { headers, prompt: [user("first"), user("second")] })
      await ticks(5)
      const started = h.processes.length
      await h.provider.shutdown()
      await first
      const { error } = await next
      expect(error).toBeInstanceOf(KiroACPConnectionError)
      expect(h.processes).toHaveLength(started)
    } finally { await h.dispose() }
  })
}

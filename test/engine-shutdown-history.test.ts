import { expect, spyOn, test } from "bun:test"
import { ACPClient, KiroACPConnectionError } from "../src/acp-client"
import { loadPersistedSession, loadReplacement } from "../src/session-storage"
import { calls, results } from "./held-calls-fixture"
import { affinity, assistant, engines, sessionFixture, turn, user } from "./session-choice-fixture"

const ticks = async (count: number) => { while (count--) await new Promise(setImmediate) }
const headers = affinity("chat"), first = [user("one")], exchange = [user("EXTERNAL"), assistant("external answer")]
const count = (text: string, part: string) => text.split(part).length - 1

for (const engine of engines) {
  function fixture(sessionId?: string) {
    const h = sessionFixture(engine), ready = spyOn(ACPClient.prototype, "waitForSessionTools").mockResolvedValue(true)
    let hold: string | undefined
    h.handle(m => m.method === hold)
    return { ...h, provider: () => h.provider(sessionId), hold(method?: string) { hold = method },
      async dispose() { ready.mockRestore(); await h.dispose() } }
  }

  for (const open of [true, false]) for (const sessionId of [undefined, "explicit"])
    test(`${engine}: a new provider tells exactly what was missed after a shutdown, open turn=${open}, explicit session=${!!sessionId}`, async () => {
      const h = fixture(sessionId), before = h.provider(), after = h.provider()
      const options = sessionId ? {} : { headers }
      try {
        h.hold(open ? "session/prompt" : undefined)
        const running = turn(before("model"), { ...options, prompt: first })
        while (!h.prompts().length) await ticks(1)
        if (!open) await running
        const used = h.prompts()[0]!.params.sessionId, seen = loadPersistedSession(h.cwd, "chat")?.seen
        if (!sessionId) expect(seen?.count).toBe(1)
        await before.shutdown()
        if (open) expect((await running).error).toBeInstanceOf(KiroACPConnectionError)
        h.hold()
        const started = h.processes.length
        // A refused request reached nobody: whoever answers it next, Kiro has to be told.
        const refused = [...first, assistant("answer"), user("REFUSED")]
        expect((await turn(before("model"), { ...options, prompt: refused })).error).toBeInstanceOf(KiroACPConnectionError)
        expect(h.processes).toHaveLength(started)
        if (!sessionId) expect(loadPersistedSession(h.cwd, "chat")).toMatchObject({ kiroSessionId: used, seen })
        const history = [...refused, assistant("answered elsewhere"), ...exchange, user("back")]
        const { body } = await turn(after("model"), { ...options, prompt: history })
        if (!sessionId) for (const part of ["REFUSED", "answered elsewhere", "EXTERNAL", "external answer", "back"]) expect(count(body, part)).toBe(1)
        expect(body).not.toContain("User: one")
        expect(h.prompts().at(-1)!.params.sessionId).toBe(used)
        expect((await turn(after("model"), { ...options, prompt: [...history, assistant("ok"), user("last")] })).body).toBe("last")
      } finally { await after.shutdown(); await h.dispose() }
    })

  for (const held of ["initialize", "session/load"]) test(`${engine}: a shutdown while the next request waits for ${held} keeps the conversation`, async () => {
    const h = fixture(), before = h.provider(), stopped = h.provider(), after = h.provider()
    try {
      await turn(before("model"), { headers, prompt: first })
      await before.shutdown()
      const saved = loadPersistedSession(h.cwd, "chat")!, prompt = [...first, assistant("answer"), user("REFUSED")]
      h.hold(held)
      const sent = () => h.messages().filter(m => m.method === held).length, earlier = sent()
      const waiting = turn(stopped("model"), { headers, prompt })
      while (sent() === earlier) await ticks(1)
      await stopped.shutdown()
      expect((await waiting).error).toBeInstanceOf(Error)
      expect(loadPersistedSession(h.cwd, "chat")).toMatchObject({ kiroSessionId: saved.kiroSessionId, seen: saved.seen })
      h.hold()
      const { body } = await turn(after("model"), { headers, prompt: [...prompt, assistant("answered elsewhere"), user("back")] })
      expect([count(body, "REFUSED"), count(body, "answered elsewhere"), count(body, "User: one")]).toEqual([1, 1, 0])
      expect(h.prompts().at(-1)!.params.sessionId).toBe(saved.kiroSessionId)
    } finally { await after.shutdown(); await h.dispose() }
  })

  test(`${engine}: a result that a shut down provider refused reaches Kiro through a new one, with its question and call`, async () => {
    const h = fixture(), before = h.provider(), after = h.provider(), model: any = before("model")
    try {
      h.hold("session/prompt")
      const running = turn(model, { headers, prompt: [user("task")] })
      while (!h.prompts().length) await ticks(1)
      const { sessionId } = h.prompts()[0]!.params, lane = model.sessionToolsFiles.get(sessionId), ipc = before.getClient().getIPCServer()!
      void fetch(`http://127.0.0.1:${ipc.getPort()}/tool/pending`, { method: "POST", headers: { authorization: `Bearer ${ipc.getSecret()}` },
        body: JSON.stringify({ callId: "c1", toolName: "echo", args: {}, laneId: lane.filePath, ...(engine === "v3" ? { laneGeneration: lane.generation } : {}) }) }).catch(() => {})
      await running
      h.hold()
      await before.shutdown()
      const history = [user("task"), calls("c1"), results({ c1: { type: "text", value: "HOST_RESULT" } })]
      expect((await turn(model, { headers, prompt: history })).error).toBeInstanceOf(KiroACPConnectionError)
      const { body, error } = await turn(after("model"), { headers, prompt: history })
      expect(error).toBeUndefined()
      expect([count(body, "HOST_RESULT"), count(body, "User: task"), count(body, "Earlier tool call: echo")]).toEqual([1, 1, 1])
    } finally { await after.shutdown(); await h.dispose() }
  })
}

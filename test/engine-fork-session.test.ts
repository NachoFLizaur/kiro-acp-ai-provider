import { expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { getSessionFilePath, loadPersistedSession, loadPromptHashes } from "../src/session-storage"
import { assistant, call, headers as main, result, user } from "./helpers/ordinary-sequences"
import { engines, openTurns } from "./open-turn-fixture"

// A host sends a fork with the affinity of its source, its own session id and no parent.
const fork = { "x-session-affinity": "ses_main", "x-opencode-session-id": "ses_fork" }
const one = [user("one")], task = [...one, assistant("answer one"), user("task")], used = [...task, assistant(call("c1")), result("c1")]
const forked = [...one, assistant("answer one"), user("fork notice"), user("fork question")]
const again = [...forked, assistant("fork answer"), user("fork again")], last = [...again, assistant("fork answer"), user("fork last")]
const next = [...used, assistant("done"), user("next")]

for (const engine of engines) {
  for (const state of ["waits for a tool", "streams", "is idle"]) test(`${engine}: a fork keeps to a session of its own while its source ${state}`, async () => {
    const h = await openTurns(engine)
    try {
      await h.ask(one, "answer one")
      const source = await h.askForTool(task, "c1"), saved = loadPersistedSession(h.cwd, "ses_main")
      let answer = state === "waits for a tool" ? undefined : h.send(used)
      if (answer) { await source.answer; source.prompt.say("part") }
      if (state === "is idle") { source.prompt.end(); await answer!.done }
      const first = await h.ask(forked, "fork answer", { headers: fork }), second = await h.ask(again, "fork answer", { headers: fork })
      expect(first.text).toContain("User: one")
      expect(second.text).toBe("fork again")
      expect(second.session).toBe(first.session)
      expect(source.prompt.cancelled).toBe(false)
      expect(loadPersistedSession(h.cwd, "ses_main")?.kiroSessionId).toBe(saved!.kiroSessionId)
      answer ??= h.send(used)
      expect((await source.answer).result).toBe("output of c1")
      if (state !== "is idle") { source.prompt.say("done"); source.prompt.end(); await answer.done }
      expect(answer.shown).toEndWith("stop")
      expect((await h.ask(next, "ok")).text).toBe("next")
      await h.restart()
      expect((await h.ask(last, "ok", { headers: fork })).text).toBe("fork last")
      expect((await h.ask([...next, assistant("ok"), user("last")], "ok")).text).toBe("last")
      expect(h.sessions()).toBe("AABBABA")
      expect(h.cancelled).toEqual([])
    } finally { await h.dispose() }
  }, 15_000)

  test(`${engine}: a working fork is left alone by its source and by cancelTurn for its source`, async () => {
    const h = await openTurns(engine)
    try {
      // The source has used other models until now, so the fork is the first to use the shared affinity.
      const working = await h.askForTool(forked, "f1", { headers: fork })
      await h.ask(task, "answer")
      await h.ask([...task, assistant("answer"), user("next")], "ok")
      expect(h.cancelTurn("ses_main")).toBe(false)
      expect(working.prompt.cancelled).toBe(false)
      const done = h.send([...forked, assistant(call("f1")), result("f1")], { headers: fork })
      expect((await working.answer).result).toBe("output of f1")
      working.prompt.end(); await done.done
      expect(h.sessions()).toBe("ABB")
      const other = await h.askForTool([...task, assistant("answer"), user("next"), assistant("ok"), user("more")], "c1")
      expect(h.cancelTurn("ses_fork")).toBe(false)
      expect(h.cancelTurn("ses_main")).toBe(true)
      expect(other.prompt.cancelled).toBe(true)
    } finally { await h.dispose() }
  }, 15_000)

  test(`${engine}: an interrupted fork leaves the turn of its source alone`, async () => {
    const h = await openTurns(engine)
    try {
      const source = await h.askForTool(one, "c1"), working = await h.askForTool(forked, "f1", { headers: fork })
      expect(h.cancelTurn("ses_fork")).toBe(true)
      expect([source.prompt.cancelled, working.prompt.cancelled]).toEqual([false, true])
      expect(h.cancelled).toEqual(["f1"])
    } finally { await h.dispose() }
  }, 15_000)

  test(`${engine}: a compacted fork restarts from its own summary while its source works`, async () => {
    const h = await openTurns(engine), compacted = [user("CHECKPOINT of the fork"), user("go on")]
    try {
      await h.ask(one, "answer one")
      const source = await h.askForTool(task, "c1")
      await h.ask(forked, "fork answer", { headers: fork })
      await h.ask(compacted, "ok", { headers: fork })
      expect((await h.ask([...compacted, assistant("ok"), user("last")], "ok", { headers: fork })).text).toBe("last")
      expect(h.sessions()).toBe("AABCC")
      expect(source.prompt.cancelled).toBe(false)
    } finally { await h.dispose() }
  }, 15_000)

  test(`${engine}: a subagent and a title request of a fork do not touch the fork or its source`, async () => {
    const h = await openTurns(engine)
    const sub = { "x-session-affinity": "ses_fork", "x-opencode-session-id": "ses_sub", "x-parent-session-id": "ses_fork" }
    try {
      const source = await h.askForTool(one, "c1"), working = await h.askForTool(forked, "f1", { headers: fork })
      await h.ask([user("title")], "a title", { headers: fork, toolless: true })
      await h.ask([user("sub task")], "sub answer", { headers: sub })
      expect((await h.ask([user("sub task"), assistant("sub answer"), user("more")], "ok", { headers: sub })).text).toBe("more")
      expect(h.sessions()).toBe("ABCDD")
      expect([source.prompt.cancelled, working.prompt.cancelled]).toEqual([false, false])
    } finally { await h.dispose() }
  }, 15_000)

  for (const state of ["busy", "idle"]) test(`${engine}: a fork leaves the configured session to its source, which is ${state}`, async () => {
    const h = await openTurns(engine, main, { sessionId: "configured" })
    try {
      const source = await h.askForTool(one, "c1"), finish = async () => {
        const answer = h.send([...one, assistant(call("c1")), result("c1")])
        await source.answer; source.prompt.end(); await answer.done
      }
      if (state === "idle") await finish()
      await h.ask(forked, "fork answer", { headers: fork })
      expect((await h.ask(again, "ok", { headers: fork })).text).toBe("fork again")
      if (state === "busy") await finish()
      expect((await h.ask([...one, assistant(call("c1")), result("c1"), assistant("done"), user("next")], "ok")).text).toBe("next")
      expect(h.prompts[0]!.session).toBe("configured")
      expect(h.sessions()).toBe("ABBA")
    } finally { await h.dispose() }
  }, 15_000)
}

const second = { "x-session-affinity": "ses_fork", "x-opencode-session-id": "ses_second" }
const deeper = [...forked, assistant("fork answer"), user("second fork")], record = (cwd: string, key: string) => getSessionFilePath(cwd, key).replace(/\.json$/, ".prompt.json")

for (const engine of engines) {
  for (const restart of [false, true]) test(`${engine}: a fork of a fork leaves the configured session and its open call alone, restart=${restart}`, async () => {
    const h = await openTurns(engine, main, { sessionId: "configured" })
    try {
      await h.ask(one, "answer one")
      await h.ask(forked, "fork answer", { headers: fork })
      if (restart) await h.restart()
      const source = await h.askForTool(task, "c1")
      await h.ask(deeper, "ok", { headers: second })
      expect((await h.ask([...deeper, assistant("ok"), user("more")], "ok", { headers: second })).text).toBe("more")
      await h.ask([user("CHECKPOINT of the second fork")], "ok", { headers: second })
      expect((await h.ask(again, "ok", { headers: fork })).text).toBe("fork again")
      expect(h.prompts[0]!.session).toBe("configured")
      expect(h.sessions()).toBe("ABACCDB")
      expect(source.prompt.cancelled).toBe(false)
      expect(h.cancelled).toEqual([])
    } finally { await h.dispose() }
  }, 15_000)

  for (const cleared of [false, true]) test(`${engine}: a conversation saved without an owner stays with the host session of its own name, cleared=${cleared}`, async () => {
    const h = await openTurns(engine), old: any = { "x-session-affinity": "chat", "x-opencode-session-id": "host" }
    try {
      await h.ask(one, "answer one")
      await h.restart()
      const path = record(h.cwd, "ses_main"), { hostSessionId, ...saved } = JSON.parse(readFileSync(path, "utf8"))
      expect(hostSessionId).toBe("ses_main")
      // A boundary in front of the first message, so that nothing of the history is left out.
      if (cleared) Object.assign(saved, { cleared: true, clearPrefix: [], clearStart: saved.hashes[0], clearOwners: ["a"], clearReplaced: ["b"] })
      writeFileSync(path, JSON.stringify(saved))
      const first = await h.ask(forked, "fork answer", { headers: fork })
      expect(first.text).toContain("User: one")
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ ...saved, hostSessionId: "ses_main" })
      expect((await h.ask(again, "ok", { headers: fork })).text).toBe("fork again")
      expect((await h.ask(task, "ok")).text).toBe("task")
      expect(h.sessions()).toBe("ABBA")

      // A host whose two ids differ is replayed once and then goes on.
      writeFileSync(record(h.cwd, "chat"), JSON.stringify({ hashes: saved.hashes, lastUsed: Date.now(), affinityId: "chat" }))
      await h.ask(task, "ok", { headers: old })
      await h.restart()
      expect((await h.ask([...task, assistant("ok"), user("next")], "ok", { headers: old })).text).toBe("next")
    } finally { await h.dispose() }
  }, 15_000)

  test(`${engine}: a session saved by 3.3.2 stays with its conversation, although a fork asks first`, async () => {
    const h = await openTurns(engine), id = "ses_0123456789abcdefABCDEF0123", own = { "x-session-affinity": id, "x-opencode-session-id": id }
    try {
      // That version saved nothing else, so the conversation is replayed once and then goes on.
      const path = getSessionFilePath(h.cwd, id)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, JSON.stringify({ kiroSessionId: "saved-by-3.3.2", lastUsed: Date.now() - 1000 }))
      expect(existsSync(record(h.cwd, id))).toBe(false)
      const headers = { ...own, "x-opencode-session-id": "ses_fork" }
      expect((await h.ask(forked, "fork answer", { headers })).text).toContain("User: one")
      expect(JSON.parse(readFileSync(record(h.cwd, id), "utf8")).hostSessionId).toBe(id)
      expect((await h.ask(task, "ok", { headers: own })).text).toContain("User: one")
      await h.restart()
      expect((await h.ask([...task, assistant("ok"), user("next")], "ok", { headers: own })).text).toBe("next")
      expect((await h.ask(again, "ok", { headers })).text).toBe("fork again")
      expect(h.sessions()).toBe("ABBA")
    } finally { await h.dispose() }
  }, 15_000)

  test(`${engine}: the conversations "job" and "job:ephemeral" both keep their own name`, async () => {
    const h = await openTurns(engine), named = (id: string) => ({ headers: { "x-session-affinity": id, "x-opencode-session-id": id } })
    try {
      await h.ask(one, "answer one", named("job"))
      await h.ask(one, "answer one", named("job:ephemeral"))
      expect(existsSync(getSessionFilePath(h.cwd, "job:ephemeral"))).toBe(true)
      expect((await h.ask(task, "ok", named("job"))).text).toBe("task")
      expect((await h.ask(task, "ok", named("job:ephemeral"))).text).toBe("task")
      expect(h.sessions()).toBe("ABAB")
    } finally { await h.dispose() }
  }, 15_000)

  test(`${engine}: a title request makes its host session the owner, also after a restart`, async () => {
    const h = await openTurns(engine)
    try {
      await h.ask([user("title")], "a title", { toolless: true })
      expect(loadPromptHashes(h.cwd, "ses_main")).toBeNull()
      await h.restart()
      await h.ask([user("fork title")], "a title", { toolless: true, headers: fork })
      await h.ask(forked, "fork answer", { headers: fork })
      expect((await h.ask(one, "answer one")).text).toBe("one")
      expect((await h.ask(again, "ok", { headers: fork })).text).toBe("fork again")
      expect(h.sessions()).toBe("ABCDC")
    } finally { await h.dispose() }
  }, 15_000)
}

// A fork made while a tool runs copies the unfinished call, which the host closes with an error.
const copied = (id: string, history: any[], text: string) => [...history, assistant(call(id)), result(id, "Tool execution interrupted", "read", "error-text"), user(text)]
const early = copied("c1", task, "fork question"), answered = [...early, assistant(call("f1")), result("f1")]
const both = copied("f1", early, "second fork"), after = [...both, assistant(call("g1")), result("g1")]
const within = (answer: Promise<any>) => Promise.race([answer, Bun.sleep(3000).then(() => ({ result: "not delivered" }))])

for (const engine of engines) {
  const finish = async (h: Awaited<ReturnType<typeof openTurns>>, open: Awaited<ReturnType<typeof h.askForTool>>, history: any[], id: string, headers = main) => {
    const count = h.prompts.length, answer = h.send(history, { headers })
    expect((await within(open.answer)).result).toBe(`output of ${id}`)
    open.prompt.say(`${id} done`); open.prompt.end(); await answer.done
    expect(answer.shown).toBe(`${id} done stop`)
    expect(h.prompts.length).toBe(count)
    const next = await h.ask([...history, assistant(`${id} done`), user("next")], "ok", { headers })
    expect([next.session, next.text]).toEqual([open.prompt.session, "next"])
  }

  for (const state of ["is prepared", "waits for its own tool", "works with its own result"])
    test(`${engine}: a source gets its result while a fork that copied the open call ${state}`, async () => {
      const h = await openTurns(engine)
      let release = () => {}
      try {
        await h.ask(one, "answer one")
        const source = await h.askForTool(task, "c1")
        if (state === "is prepared") {
          const setup = h.holdSetup()
          release = setup.release
          const waiting = h.send(early, { headers: fork })
          await setup.entered()
          const answer = h.send(used)
          expect((await within(source.answer)).result).toBe("output of c1")
          source.prompt.say("c1 done"); source.prompt.end(); await answer.done
          expect(answer.shown).toBe("c1 done stop")
          release()
          const forkPrompt = await h.arrived(3)
          forkPrompt.say("fork answer"); forkPrompt.end(); await waiting.done
          expect(waiting.shown).toBe("fork answer stop")
          const more = await h.ask([...used, assistant("c1 done"), user("next")], "ok")
          expect([more.session, more.text]).toEqual([source.prompt.session, "next"])
        } else {
          const working = await h.askForTool(early, "f1", { headers: fork })
          if (state === "works with its own result") {
            const answer = h.send(answered, { headers: fork })
            expect((await within(working.answer)).result).toBe("output of f1")
            working.prompt.say("fork"); await Bun.sleep(5)
            await finish(h, source, used, "c1")
            working.prompt.say("answer"); working.prompt.end(); await answer.done
            expect(answer.shown).toBe("fork answer stop")
          } else {
            await finish(h, source, used, "c1")
            await finish(h, working, answered, "f1", fork)
          }
        }
        expect([h.steered, h.cancelled]).toEqual([[], []])
      } finally { release(); await h.dispose() }
    }, 15_000)

  test(`${engine}: a source and its fork get their results while a fork of the fork works`, async () => {
    const h = await openTurns(engine)
    try {
      await h.ask(one, "answer one")
      const source = await h.askForTool(task, "c1"), direct = await h.askForTool(early, "f1", { headers: fork })
      const deep = await h.askForTool(both, "g1", { headers: second }), answer = h.send(after, { headers: second })
      expect((await within(deep.answer)).result).toBe("output of g1")
      deep.prompt.say("deep"); await Bun.sleep(5)
      await finish(h, direct, answered, "f1", fork)
      await finish(h, source, used, "c1")
      deep.prompt.say("answer"); deep.prompt.end(); await answer.done
      expect(answer.shown).toBe("deep answer stop")
      expect(h.sessions()).toBe("AABCBA")
      expect([h.steered, h.cancelled]).toEqual([[], []])
    } finally { await h.dispose() }
  }, 15_000)
}

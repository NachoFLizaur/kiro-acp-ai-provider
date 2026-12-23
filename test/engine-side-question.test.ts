import { expect, spyOn, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { loadPersistedSession, loadPromptHashes } from "../src/session-storage"
import { assistant, call, result, user } from "./helpers/ordinary-sequences"
import { engines, image, openTurns, people } from "./open-turn-fixture"

// A host asks a side question with the settled history, which ends with the last tool result, and with the ids and tools of the conversation.
const one = [user("one")], task = [...one, assistant("answer one"), user("task")], told = [...task, assistant(call("c1")), result("c1")]
const seen: any = { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "read", output: { type: "content", value: [{ type: "text", text: "see" }, image] } }] }
const ask = (history: any[], text = "QUESTION") => [...history, user(text)]
const asks = (prompt: { text: string }) => prompt.text.includes("QUESTION")

for (const engine of engines) for (const [who, headers] of Object.entries(people)) {
  const key = headers["x-opencode-session-id"]!

  test(`${engine}: a side question leaves the running answer and the next tool call of ${who} alone`, async () => {
    const h = await openTurns(engine, headers)
    try {
      await h.ask(one, "answer one")
      const { prompt, answer } = await h.askForTool(task, "c1"), turn = h.send(told)
      await answer; prompt.say("first"); await Bun.sleep(5)
      const saved = loadPersistedSession(h.cwd, key), history = loadPromptHashes(h.cwd, key)
      const side = await h.ask(ask(told), "side answer")
      expect(side.text).toContain("output of c1")
      expect(loadPersistedSession(h.cwd, key)).toEqual(saved)
      expect(loadPromptHashes(h.cwd, key)).toEqual(history)
      prompt.say("second")
      const second = prompt.call("c2")
      await turn.done
      expect(turn.shown).toBe("first second c2 tool-calls")
      const used = [...told, assistant("first second", call("c2")), result("c2")], last = h.send(used)
      expect((await second).result).toBe("output of c2")
      prompt.say("done"); prompt.end(); await last.done
      expect(last.shown).toBe("done stop")
      expect((await h.ask([...used, assistant("done"), user("next")], "ok")).text).toBe("next")
      expect(h.sessions()).toBe("AABA")
      expect([h.steered, h.cancelled]).toEqual([[], []])
    } finally { await h.dispose() }
  }, 15_000)

  for (const state of ["waits for another request", "tells Kiro a message", "hands over an image"])
    test(`${engine}: a side question leaves the result of ${who} alone while its request ${state}`, async () => {
      const h = await openTurns(engine, headers)
      let release = () => {}
      try {
        await h.ask(one, "answer one")
        const { prompt, answer } = await h.askForTool(task, "c1")
        let sent = told
        if (state === "waits for another request") {
          const setup = h.holdSetup()
          release = setup.release
          void h.send([...one, user("SUMMARIZE")])
          await setup.entered()
        }
        if (state === "tells Kiro a message") {
          h.state.steering = new Promise<void>(resolve => { release = resolve })
          sent = [...told, user("also this")]
        }
        if (state === "hands over an image") {
          h.state.confirm = false; release = () => prompt.end("cancelled")
          sent = [...task, assistant(call("c1")), seen]
        }
        const turn = h.send(sent)
        if (state === "hands over an image") while (!prompt.cancelled) await Bun.sleep(1)
        const side = h.send(ask(sent)), other = h.send(ask(sent))
        await Bun.sleep(20); release()
        expect((await answer).status).toBe("success")
        await h.arrived(state === "tells Kiro a message" ? 4 : 5)
        for (const open of h.prompts.filter(asks)) { open.say("side answer"); open.end() }
        await Promise.all([side.done, other.done])
        const main = state === "hands over an image" ? h.prompts.find(sent => sent.images && !asks(sent))! : prompt
        main.say("done"); main.end(); await turn.done
        expect([turn.shown, side.shown, other.shown]).toEqual(["done stop", "side answer stop", "side answer stop"])
        expect(h.steered).toEqual(state === "tells Kiro a message" ? ["also this"] : [])
        const next = await h.ask([...sent, assistant("done"), user("next")], "ok")
        expect([next.session, next.text]).toEqual([prompt.session, "next"])
      } finally { release(); await h.dispose() }
    }, 15_000)

  test(`${engine}: a side question leaves ${who} alone when its turn already has a session of its own`, async () => {
    const h = await openTurns(engine, headers)
    try {
      await h.ask(one, "answer one")
      const summary = h.send([...one, assistant("answer one"), user("SUMMARIZE")])
      await h.arrived(2)
      const { prompt, answer } = await h.askForTool(task, "c1")
      const turn = h.send(told), side = h.send(ask(told))
      expect((await answer).result).toBe("output of c1")
      const other = await h.arrived(4)
      other.say("side answer"); other.end(); await side.done
      prompt.say("done"); prompt.end(); h.prompts[1]!.end(); await turn.done; await summary.done
      expect([turn.shown, side.shown]).toEqual(["done stop", "side answer stop"])
      expect(h.sessions()).toBe("AABC")
    } finally { await h.dispose() }
  }, 15_000)

  test(`${engine}: an interrupt stops ${who} and its side question, and the next message is answered`, async () => {
    const h = await openTurns(engine, headers)
    try {
      await h.ask(one, "answer one")
      const { prompt, answer } = await h.askForTool(task, "c1"), turn = h.send(told)
      await answer; prompt.say("half"); await Bun.sleep(5)
      const side = h.send(ask(told)), other = await h.arrived(3)
      expect(h.cancelTurn()).toBe(true)
      await Promise.all([turn.done, side.done])
      expect([prompt.cancelled, other.cancelled]).toEqual([true, true])
      const next = await h.ask([...told, assistant("half"), user("next")], "ok")
      expect(next.session).toBe(prompt.session)
      expect(next.text).toEndWith("next")
      expect(next.text).not.toContain("QUESTION")
    } finally { await h.dispose() }
  }, 15_000)

  test(`${engine}: results of ${who} that come one by one go on with the turn around a side question`, async () => {
    const h = await openTurns(engine, headers)
    try {
      await h.ask(one, "answer one")
      const both = h.send(task), prompt = await h.arrived(2), first = prompt.call("c1", true), second = prompt.call("c2")
      await both.done
      expect(both.shown).toBe("c1 c2 tool-calls")
      const some = [...task, assistant(call("c1"), call("c2")), result("c1")], all = [...some, result("c2")]
      void h.send(some)
      expect((await first).result).toBe("output of c1")
      const side = await h.ask(ask(some), "side answer")
      expect(side.session).not.toBe(prompt.session)
      const turn = h.send(all)
      expect((await second).result).toBe("output of c2")
      prompt.say("done"); prompt.end(); await turn.done
      expect(turn.shown).toBe("done stop")
      expect(h.steered).toEqual([])
    } finally { await h.dispose() }
  }, 15_000)

  test(`${engine}: a repeated request of ${who} is answered beside the turn that still streams`, async () => {
    const h = await openTurns(engine, headers)
    try {
      await h.ask(one, "answer one")
      const { prompt, answer } = await h.askForTool(task, "c1"), turn = h.send(told)
      await answer; prompt.say("first"); await Bun.sleep(5)
      const again = h.send(told), other = await h.arrived(3)
      other.say("again"); other.end(); await again.done
      prompt.say("second"); prompt.end(); await turn.done
      expect([turn.shown, again.shown]).toEqual(["first second stop", "again stop"])
      expect(other.text).toContain("output of c1")
      const next = await h.ask([...told, assistant("first second"), user("next")], "ok")
      expect([next.session, next.text]).toEqual([prompt.session, "next"])
    } finally { await h.dispose() }
  }, 15_000)

  test(`${engine}: a refused request of ${who} can bring its result again, also after a side question`, async () => {
    const h = await openTurns(engine, headers)
    const refuse = spyOn(KiroACPLanguageModel.prototype as any, "resumeWithToolResults")
    try {
      await h.ask(one, "answer one")
      const { prompt, answer } = await h.askForTool(task, "c1")
      refuse.mockImplementationOnce(async () => { await Bun.sleep(10); throw new Error("refused") })
      const turn = h.send(told), side = h.send(ask(told)), other = await h.arrived(3)
      other.say("side answer"); other.end(); await turn.done; await side.done
      expect([turn.shown, side.shown]).toEqual(["thrown refused", "side answer stop"])
      const again = h.send(told)
      expect((await answer).result).toBe("output of c1")
      prompt.say("done"); prompt.end(); await again.done
      expect(again.shown).toBe("done stop")
      expect(h.sessions()).toBe("AAB")
    } finally { refuse.mockRestore(); await h.dispose() }
  }, 15_000)

  test(`${engine}: a request of ${who} that failed after its result is answered again`, async () => {
    const h = await openTurns(engine, headers)
    try {
      await h.ask(one, "answer one")
      const { prompt, answer } = await h.askForTool(task, "c1"), turn = h.send(told)
      await answer; prompt.fail("the model is overloaded"); await turn.done
      expect(turn.shown).toContain("overloaded")
      const again = await h.ask(told, "done")
      expect(again.text).toContain("output of c1")
      expect((await h.ask([...told, assistant("done"), user("next")], "ok")).text).toBe("next")
    } finally { await h.dispose() }
  }, 15_000)
}

for (const [who, headers] of Object.entries(people)) {
  test(`v3: a request of ${who} that is aborted before its turn can bring its result again, also after a side question`, async () => {
    const h = await openTurns("v3", headers), abort = new AbortController()
    try {
      await h.ask(one, "answer one")
      const { prompt, answer } = await h.askForTool(task, "c1"), held = h.holdSetup()
      void h.send([...one, user("SUMMARIZE")])
      await held.entered()
      const turn = h.send(told, { signal: abort.signal }), side = h.send(ask(told))
      abort.abort(); await turn.done
      const again = h.send(told)
      held.release()
      expect((await answer).result).toBe("output of c1")
      await h.arrived(4)
      const other = h.prompts.find(asks)!
      other.say("side answer"); other.end(); await side.done
      prompt.say("done"); prompt.end(); await again.done
      expect([again.shown, side.shown]).toEqual(["done stop", "side answer stop"])
      expect(h.steered).toEqual([])
    } finally { await h.dispose() }
  }, 15_000)

  test(`v3: a side question leaves the late result of ${who} to the request that brought it`, async () => {
    const h = await openTurns("v3", headers)
    try {
      await h.ask(one, "answer one")
      const { prompt } = await h.askForTool(task, "c1")
      prompt.end(); await Bun.sleep(20)
      const setup = h.holdSetup(), turn = h.send(told)
      await setup.entered()
      const side = h.send(ask(told))
      await Bun.sleep(5); setup.release()
      const a = await h.arrived(3), b = await h.arrived(4), [late, other] = asks(a) ? [b, a] : [a, b]
      other.say("side answer"); other.end(); late.say("done"); late.end()
      await Promise.all([turn.done, side.done])
      expect([turn.shown, side.shown]).toEqual(["done stop", "side answer stop"])
      expect([late.session === prompt.session, other.session === prompt.session]).toEqual([true, false])
      expect((await h.ask([...told, assistant("done"), user("next")], "ok")).text).toBe("next")
    } finally { await h.dispose() }
  }, 15_000)
}

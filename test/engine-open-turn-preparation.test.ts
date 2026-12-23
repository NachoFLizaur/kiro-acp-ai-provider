import { expect, test } from "bun:test"
import { assistant, call, result, user } from "./helpers/ordinary-sequences"
import { engines, image, openTurns, people } from "./open-turn-fixture"

const one = [user("one")], task = [...one, assistant("answer one"), user("task")]
const seen: any = { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "read", output: { type: "content", value: [{ type: "text", text: "see" }, image] } }] }
const used = [...task, assistant(call("c1")), seen]
const summaries = { "a rewritten history": [...one, user("SUMMARIZE")], "an added message": [...task, user("SUMMARIZE")] }

for (const engine of engines) for (const [who, headers] of Object.entries(people)) {
  for (const [shape, summary] of Object.entries(summaries)) {
    test(`${engine}: a summary with ${shape} leaves ${who} alone while its request is prepared`, async () => {
      const h = await openTurns(engine, headers)
      try {
        await h.ask(one, "answer one")
        const setup = h.holdSetup(), turn = h.send(task)
        await setup.entered()
        const side = h.send(summary)
        await Bun.sleep(20); setup.release()
        const prompt = await h.arrived(2), other = await h.arrived(3)
        prompt.say("answer"); other.say("summary"); other.end(); await side.done; prompt.end(); await turn.done
        expect([turn.shown, side.shown]).toEqual(["answer stop", "summary stop"])
        expect((await h.ask([...task, assistant("answer"), user("next")], "ok")).text).toBe("next")
        expect(h.sessions()).toBe("AABA")
      } finally { await h.dispose() }
    }, 15_000)

    test(`${engine}: a summary with ${shape} leaves ${who} alone while an image result is handed over`, async () => {
      const h = await openTurns(engine, headers)
      try {
        await h.ask(one, "answer one")
        const { prompt, answer } = await h.askForTool(task, "c1")
        h.state.confirm = false
        const turn = h.send(used)
        await answer; while (!prompt.cancelled) await Bun.sleep(1)
        const side = h.send(summary)
        await Bun.sleep(20); prompt.end("cancelled")
        const [a, b] = [await h.arrived(3), await h.arrived(4)], [follow, other] = a.images ? [a, b] : [b, a]
        other.say("summary"); other.end(); await side.done
        follow.say("I see it"); follow.end(); await turn.done
        expect([turn.shown, side.shown]).toEqual(["I see it stop", "summary stop"])
        expect(follow.session).toBe(prompt.session)
        const next = await h.ask([...used, assistant("I see it"), user("next")], "ok")
        expect([next.session, next.text]).toEqual([prompt.session, "next"])
      } finally { await h.dispose() }
    }, 15_000)
  }

  test(`${engine}: an edit replaces a request of ${who} that was interrupted before its prompt was sent`, async () => {
    const h = await openTurns(engine, headers), abort = new AbortController()
    try {
      await h.ask(one, "answer one")
      const setup = h.holdSetup(), turn = h.send(task, { signal: abort.signal })
      await setup.entered()
      abort.abort()
      const edited = [...one, assistant("answer one"), user("task, edited")], other = h.send(edited)
      await Bun.sleep(5); setup.release()
      const prompt = await h.arrived(2)
      prompt.say("ok"); prompt.end(); await Promise.all([turn.done, other.done])
      expect(turn.shown).toContain("cancelled")
      expect(prompt.text).toEndWith("task, edited")
      expect((await h.ask([...edited, assistant("ok"), user("next")], "ok")).text).toBe("next")
      expect(h.prompts).toHaveLength(3)
    } finally { await h.dispose() }
  }, 15_000)

  test(`${engine}: a request of ${who} that fails before its prompt does not hold the conversation`, async () => {
    const h = await openTurns(engine, headers)
    try {
      await h.ask(one, "answer one")
      const turn = h.send([...task, { role: "tool", content: undefined }])
      await turn.done
      expect(turn.shown).toStartWith("thrown")
      const edited = [...one, assistant("answer one"), user("task, edited")]
      const prompt = await h.ask(edited, "ok"), next = await h.ask([...edited, assistant("ok"), user("next")], "ok")
      expect([next.session, next.text]).toEqual([prompt.session, "next"])
    } finally { await h.dispose() }
  }, 15_000)
}

for (const [who, headers] of Object.entries(people)) test(`v3: a message that does not name the open call of ${who} runs beside it after Kiro ended the turn`, async () => {
  const h = await openTurns("v3", headers), added = [...task, user("SUMMARIZE")], text = { ...seen, content: [{ ...seen.content[0], output: { type: "text", value: "RESULT" } }] }
  try {
    await h.ask(one, "answer one")
    const { prompt, answer } = await h.askForTool(task, "c1")
    prompt.end(); await Bun.sleep(20)
    await h.ask(added, "summary")
    expect(await Promise.race([answer, Bun.sleep(30).then(() => "waits")])).toBe("waits")
    const late = await h.ask([...task, assistant(call("c1")), text], "done")
    expect(late.session).toBe(prompt.session)
    expect(late.text.split("RESULT")).toHaveLength(2)
    expect((await h.ask([...task, assistant(call("c1")), text, assistant("done"), user("next")], "ok")).text).toBe("next")
    expect(h.sessions()).toBe("AABAA")
  } finally { await h.dispose() }
}, 15_000)

for (const [who, headers] of Object.entries(people)) test(`v3: ${who} goes on in its session when it continues without the result of a turn that Kiro ended`, async () => {
  const h = await openTurns("v3", headers), added = [...task, user("never mind")]
  try {
    await h.ask(one, "answer one")
    const { prompt } = await h.askForTool(task, "c1")
    prompt.end(); await Bun.sleep(20)
    await h.ask(added, "fine")
    const next = await h.ask([...added, assistant("fine"), user("next")], "ok")
    expect(next.session).toBe(prompt.session)
    expect(next.text).toMatch(/User: never mind[\s\S]*Assistant: fine[\s\S]*next$/)
    expect((await h.ask([...added, assistant("fine"), user("next"), assistant("ok"), user("last")], "ok")).text).toBe("last")
    expect(h.sessions()).toBe("AABAA")
  } finally { await h.dispose() }
}, 15_000)

for (const [who, headers] of Object.entries(people)) for (const [shape, summary] of Object.entries(summaries)) for (const text of ["", "part"])
  test(`v3: a summary with ${shape} leaves ${who} alone while its lost session is replaced, text before=${!!text}`, async () => {
    const h = await openTurns("v3", headers)
    try {
      await h.ask(one, "answer one")
      const first = await h.askForTool(task, "c1"), told = [...task, assistant(call("c1")), result("c1")], turn = h.send(told)
      await first.answer
      if (text) { first.prompt.say(text); await Bun.sleep(5) }
      const setup = h.holdSetup()
      h.lose(first.prompt.session); first.prompt.fail(`Session not found: ${first.prompt.session}`)
      await setup.entered()
      const side = h.send(summary)
      await Bun.sleep(20); setup.release()
      const a = await h.arrived(3), b = await h.arrived(4), [again, other] = a.text.includes("SUMMARIZE") ? [b, a] : [a, b]
      again.say("answer"); other.say("summary"); other.end(); await side.done; again.end(); await turn.done
      expect([turn.shown, side.shown]).toEqual([`${text} answer stop`.trim(), "summary stop"])
      const next = await h.ask([...told, assistant("answer"), user("next")], "ok")
      expect([next.session, next.text]).toEqual([again.session, "next"])
    } finally { await h.dispose() }
  }, 15_000)

import { expect, test } from "bun:test"
import { assistant, call, headers as main, result, user } from "./helpers/ordinary-sequences"
import { child, engines, image, openTurns, people } from "./open-turn-fixture"

const one = [user("one")], task = [...one, assistant("answer one"), user("task")]
const beside = {
  "a compacted history with a reminder": [user("CHECKPOINT one"), user("reminder")],
  "an edited message": [...one, assistant("answer one"), user("task, edited")],
  "an added message": [...task, user("another")],
}

for (const engine of engines) for (const [who, headers] of Object.entries(people)) {
  for (const [shape, prompt] of Object.entries(beside)) for (const by of ["cancelTurn", "both"])
    test(`${engine}: an interrupt of ${who} by ${by} stops the old call and the turn beside it, ${shape}`, async () => {
      const h = await openTurns(engine, headers), abort = new AbortController()
      try {
        const old = await h.askForTool(task, "c1"), current = await h.askForTool(prompt, "c2", { signal: abort.signal })
        if (by === "both") abort.abort()
        expect(h.cancelTurn()).toBe(true)
        expect([(await old.answer).code, (await current.answer).code]).toEqual(["TOOL_CANCELLED", "TOOL_CANCELLED"])
        expect(h.cancelled.sort()).toEqual(["c1", "c2"])
        expect([old.prompt.cancelled, current.prompt.cancelled]).toEqual([true, true])
        expect(h.cancelTurn()).toBe(false)
        const stopped = [...prompt, assistant(call("c2")), result("c2", "Tool execution aborted", "read", "error-text"), user("go on")]
        expect((await h.ask(stopped, "ok")).text).toEndWith("go on")
        expect((await h.ask([...stopped, assistant("ok"), user("next")], "ok")).text).toBe("next")
        expect(h.cancelled).toHaveLength(2)
      } finally { await h.dispose() }
    }, 15_000)

  test(`${engine}: cancelTurn stops the message of ${who} and the summary that was still running`, async () => {
    const h = await openTurns(engine, headers)
    try {
      await h.ask(one, "answer one")
      const summary = h.send([...one, user("SUMMARIZE")]), written = await h.arrived(2)
      const { prompt, answer } = await h.askForTool(task, "c1")
      expect(h.cancelTurn()).toBe(true)
      await summary.done
      expect(summary.shown).toContain("cancelled")
      expect([written.cancelled, prompt.cancelled, (await answer).code]).toEqual([true, true, "TOOL_CANCELLED"])
      expect(h.cancelled).toEqual(["c1"])
    } finally { await h.dispose() }
  }, 15_000)

  test(`${engine}: cancelTurn stops a turn of ${who} that goes on beside another after a tool result`, async () => {
    const h = await openTurns(engine, headers), edited = beside["an edited message"]
    try {
      await h.askForTool(task, "c1")
      const current = await h.askForTool(edited, "c2")
      const answer = h.send([...edited, assistant(call("c2")), result("c2")])
      await current.answer; current.prompt.say("text"); await Bun.sleep(5)
      expect(h.cancelTurn()).toBe(true)
      await answer.done
      expect(answer.shown).toContain("text Request was cancelled by user")
      expect(current.prompt.cancelled).toBe(true)
      expect(h.cancelled).toEqual(["c1"])
    } finally { await h.dispose() }
  }, 15_000)

  for (const next of ["the next message", "the same request"]) test(`${engine}: cancelTurn stops a request of ${who} that has not sent its prompt, then ${next}`, async () => {
    const h = await openTurns(engine, headers)
    try {
      await h.ask(one, "answer one")
      const setup = h.holdSetup(), turn = h.send(task)
      await setup.entered()
      expect(h.cancelTurn()).toBe(true)
      expect(h.cancelTurn()).toBe(false)
      setup.release(); await turn.done
      expect(turn.shown).toBe("Request was cancelled by user")
      expect(h.prompts).toHaveLength(1)
      const prompt = await h.ask(next === "the same request" ? task : [...task, user("more")], "ok")
      expect(prompt.text).toBe(next === "the same request" ? "task" : "task\n\n---\n\nmore")
      expect(h.sessions()).toBe("AA")
    } finally { await h.dispose() }
  }, 15_000)

  test(`${engine}: cancelTurn during an image hand-over of ${who} keeps the image from being sent`, async () => {
    const h = await openTurns(engine, headers)
    const seen: any = { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "read", output: { type: "content", value: [image] } }] }
    try {
      const { prompt, answer } = await h.askForTool(task, "c1")
      h.state.confirm = false
      const turn = h.send([...task, assistant(call("c1")), seen])
      await answer; while (!prompt.cancelled) await Bun.sleep(1)
      expect(h.cancelTurn()).toBe(true)
      prompt.end("cancelled"); await turn.done
      expect(turn.shown).toContain("cancelled")
      expect(h.prompts).toHaveLength(1)
    } finally { await h.dispose() }
  }, 15_000)
}

for (const engine of engines) test(`${engine}: cancelTurn for a conversation leaves its subagent alone, also before a prompt was sent`, async () => {
  const h = await openTurns(engine), prompt = [user("child task")]
  try {
    const setup = h.holdSetup(), sub = h.send(prompt, { headers: child })
    await setup.entered()
    expect(h.cancelTurn("ses_main")).toBe(false)
    setup.release()
    const got = await h.arrived(1)
    expect(h.cancelTurn(main["x-opencode-session-id"])).toBe(false)
    got.say("done"); got.end(); await sub.done
    expect(sub.shown).toBe("done stop")
  } finally { await h.dispose() }
}, 15_000)

for (const engine of engines) for (const [who, headers] of Object.entries(people)) test(`${engine}: a message that ${who} sends while cancelTurn reports a call is not cancelled with it`, async () => {
  const h = await openTurns(engine, headers)
  try {
    await h.ask(one, "answer one")
    const { answer } = await h.askForTool(task, "c1")
    let next: ReturnType<typeof h.send> | undefined
    h.onCancelled(() => { next ??= h.send([...one, assistant("answer one"), user("instead")]) })
    expect(h.cancelTurn()).toBe(true)
    expect((await answer).code).toBe("TOOL_CANCELLED")
    const prompt = await Promise.race([h.arrived(3), next!.done.then(() => undefined)])
    expect(prompt?.text).toEndWith("instead")
    prompt!.say("ok"); prompt!.end(); await next!.done
    expect(next!.shown).toBe("ok stop")
  } finally { await h.dispose() }
}, 15_000)

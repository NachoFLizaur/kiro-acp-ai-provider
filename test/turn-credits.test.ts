import { afterAll, beforeAll, expect, spyOn, test } from "bun:test"
import { calls, heldCallsFixture, PNG, results, tools, user } from "./held-calls-fixture"
import { assistant } from "./helpers/ordinary-sequences"
import { acceptDocuments, type FakeACPProcess } from "./v3-fixtures"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"

let refuseDocuments: () => void
beforeAll(() => { refuseDocuments = acceptDocuments() })
afterAll(() => refuseDocuments())

const engines = ["v2", "v3"] as const
const base64 = (id: string) => Buffer.from(`%PDF-1.7\n${id}`).toString("base64")
const content = (...value: any[]) => ({ type: "content", value })
const pdf = (id: string) => content({ type: "file-data", mediaType: "application/pdf", filename: `${id}.pdf`, data: base64(id) })
const image = content(PNG), done = { type: "text", value: "done" }
const headers = { "x-session-affinity": "conversation", "x-opencode-session-id": "host" }
const errors = (parts: any[]) => parts.flatMap(part => part.type === "error" ? [part.error.message] : [])
const documents = (prompt: any) => prompt.prompt.filter((block: any) => block.type === "resource").length
/** The credits on the last text, the last reasoning and the end of an answer. */
const credits = (parts: any[]) => ["text-end", "reasoning-end", "finish"].map(type => parts.findLast(part => part.type === type)?.providerMetadata?.kiro?.credits)
const all = (value: number) => [value, value, value].map(item => expect.closeTo(item, 10))

/** One conversation; `answer` says and reports something for a prompt before it ends. */
async function open(engine: "v2" | "v3") {
  const h = await heldCallsFixture(engine, ["first"])
  let total = 0
  const report = (process: FakeACPProcess, sessionId: string, value?: number, status = "completed") => {
    if (engine === "v2") {
      // Each model request ends with the context alone, each prompt with one report that has its duration.
      process.notify("_kiro.dev/metadata", { sessionId, contextUsagePercentage: 1 })
      process.notify("_kiro.dev/metadata", { sessionId, contextUsagePercentage: 1, turnDurationMs: 5,
        ...(value === undefined ? {} : { meteringUsage: [{ unit: "credit", unitPlural: "credits", value }] }) })
      return
    }
    const info = (kiro: unknown) => process.notify("session/update", { sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro } } })
    info({ kind: "turn_completion", status, elapsedTime: 5, promptTurnSummaries: value === undefined ? [] : [{ unit: "credit", usage: value }] })
    info({ kind: "session_usage", credits: [{ unit: "credit", usage: total += value ?? 0 }] })
  }
  const say = (process: FakeACPProcess, sessionId: string) => {
    for (const [sessionUpdate, text] of [["agent_thought_chunk", "thinking"], ["agent_message_chunk", "answer"]])
      process.notify("session/update", { sessionId, update: { sessionUpdate, content: { type: "text", text } } })
  }
  const answer = (value?: number) => (message: any, process: FakeACPProcess) => {
    say(process, message.params.sessionId); report(process, message.params.sessionId, value); process.reply(message.id, { stopReason: "end_turn" })
  }
  const call = (id: string) => (message: any, process: FakeACPProcess) => { open = { id: message.id, sessionId: message.params.sessionId }; h.announce([id], process); void h.hold(id) }
  const fail = (value: number | undefined, id: string) => (message: any, process: FakeACPProcess) => {
    report(process, message.params.sessionId, value, "failed")
    process.error(message.id, -32000, "Password protected documents are not supported.", { errorType: "DocumentValidationError", retryErrorType: id })
  }
  /** Kiro 3 reports a cancelled prompt before its reply, Kiro 2 after it. */
  const cancelled = (process: FakeACPProcess, id: number, sessionId: string, value?: number) => {
    if (engine === "v3") report(process, sessionId, value, "aborted")
    process.reply(id, { stopReason: "cancelled" })
    if (engine === "v2") report(process, sessionId, value)
  }
  const lose = (process: FakeACPProcess, sessionId: string) => process.notify("session/update", { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
  let open: { id: number; sessionId: string } | undefined
  return {
    ...h, report, cancelled, say, answer, call, fail, lose,
    process: () => h.processes.at(-1)!,
    /** Play the prompts after the first one. */
    play(...steps: Array<(message: any, process: FakeACPProcess) => void>) { h.next((message, process) => steps.shift()!(message, process)) },
    /** The running prompt: the first one, or the one that made the last call. */
    running: () => open ?? { id: h.processes.flatMap(({ messages }) => messages).find(message => message.method === "session/prompt")!.id, sessionId: h.prompts[0].sessionId },
    /** End the prompts that the follow-ups cancel, each with its credits. */
    cancelWith(...values: Array<number | undefined>) {
      h.onCancel(process => { const { id, sessionId } = this.running(); cancelled(process, id, sessionId, values.shift()) })
    },
    total: () => h.model.getTotalCredits(),
  }
}
type Conversation = Awaited<ReturnType<typeof open>>
async function conversation(engine: "v2" | "v3", run: (h: Conversation) => Promise<void>) {
  const h = await open(engine)
  try { await run(h) } finally { await h.dispose() }
}
const task = [user("task")], first = (output: any) => [...task, calls("first"), results({ first: output })]
const settled = () => Bun.sleep(10)
/** Finish the first turn, with a text result and one prompt. */
async function firstTurn(h: Conversation, value: number) {
  await h.send(task)
  const rest = h.send(first(done)), { id, sessionId } = h.running()
  await h.responses.get("first")
  h.report(h.process(), sessionId, value); h.process().reply(id, { stopReason: "end_turn" })
  await rest
  return [...first(done), assistant("answer")]
}
/** Cancel without a report, which then comes with the next prompt or never. */
const silent = (h: Conversation) => h.onCancel(process => process.reply(h.running().id, { stopReason: "cancelled" }))

for (const [engine, name, output] of [["v2", "image", image], ["v3", "image", image], ["v3", "PDF", pdf("tool")]] as const)
  for (const generate of [false, true]) test(`${engine}: a turn counts the prompt that was cancelled for a follow-up with a tool's ${name}, generate=${generate}`, () => conversation(engine, async h => {
    h.cancelWith(0.4); h.play(h.answer(0.25), h.answer(0.1))
    const opening = (await h.send(task)).parts
    expect(opening.filter(part => part.providerMetadata?.kiro?.credits !== undefined)).toEqual([])
    const history = first(output)
    if (generate) {
      const got: any = await h.model.doGenerate({ tools, prompt: history, headers })
      expect(got.content.map((part: any) => [part.type, part.providerMetadata.kiro.credits])).toEqual([["reasoning", 0.65], ["text", 0.65]])
      expect(got.providerMetadata.kiro).toMatchObject({ credits: 0.65, creditsUnit: "credit", turnDurationMs: 5 })
    } else expect(credits((await h.send(history)).parts)).toEqual(all(0.65))
    expect(h.prompts).toHaveLength(2)
    expect(h.total()).toBeCloseTo(0.65, 10)
    expect(credits((await h.send([...history, assistant("answer"), user("more")])).parts)).toEqual(all(0.1))
    expect(h.total()).toBeCloseTo(0.75, 10)
  }))

for (const engine of engines) {
  test(`${engine}: two follow-ups in one turn add up`, () => conversation(engine, async h => {
    h.cancelWith(0.4, 0.2); h.play(h.call("second"), h.answer(0.1))
    await h.send(task)
    const history = first(image), middle = (await h.send(history)).parts
    expect(middle.at(-1).finishReason.unified).toBe("tool-calls")
    expect(credits(middle)).toEqual([undefined, undefined, undefined])
    expect(credits((await h.send([...history, calls("second"), results({ second: image })])).parts)).toEqual(all(0.7))
    expect(h.prompts).toHaveLength(3)
    expect(h.total()).toBeCloseTo(0.7, 10)
  }))

  test(`${engine}: a tool round without a follow-up after one keeps the credits`, () => conversation(engine, async h => {
    h.cancelWith(0.4); h.play(h.call("second"))
    await h.send(task)
    const history = first(image)
    await h.send(history)
    const rest = h.send([...history, calls("second"), results({ second: done })])
    await h.responses.get("second")
    const { id, sessionId } = h.running()
    h.say(h.process(), sessionId); h.report(h.process(), sessionId, 0.1); h.process().reply(id, { stopReason: "end_turn" })
    expect(credits((await rest).parts)).toEqual(all(0.5))
    expect(h.total()).toBeCloseTo(0.5, 10)
  }))

  for (const [cancelled, followed, sum] of [[undefined, 0.25, 0.25], [0.4, undefined, 0.4], [undefined, undefined, undefined]] as const)
    test(`${engine}: a prompt without a report adds nothing, also not the turn before, cancelled=${cancelled}, follow-up=${followed}`, () => conversation(engine, async h => {
      const history = [...await firstTurn(h, 5), user("look")]
      h.cancelWith(cancelled)
      // Kiro 2 may also send nothing at all.
      h.play(h.call("second"), (message, process) => {
        if (followed !== undefined) return h.answer(followed)(message, process)
        h.say(process, message.params.sessionId); process.reply(message.id, { stopReason: "end_turn" })
      })
      if (engine === "v2" && cancelled === undefined) silent(h)
      await h.send(history)
      const { parts } = await h.send([...history, calls("second"), results({ second: image })])
      expect(credits(parts)).toEqual(sum === undefined ? [undefined, undefined, null] : all(sum))
      expect(h.total()).toBeCloseTo(5 + (sum ?? 0), 10)
    }))

  test(`${engine}: an interrupted follow-up reports no credits and leaves none to the next turn`, () => conversation(engine, async h => {
    const abort = new AbortController()
    h.cancelWith(0.4)
    await h.send(task)
    h.play((message, process) => {
      h.say(process, message.params.sessionId)
      h.onCancel(() => h.cancelled(process, message.id, message.params.sessionId, 0.3))
      abort.abort()
    }, h.answer(0.1))
    const { parts } = await h.send(first(image), { abortSignal: abort.signal })
    expect(errors(parts)).toEqual(["Request was cancelled by user"])
    expect(credits(parts).filter(value => value !== undefined)).toEqual([])
    expect(h.total()).toBe(0)
    expect(credits((await h.send([...first(image), user("next")])).parts)).toEqual(all(0.1))
    expect(h.total()).toBeCloseTo(0.1, 10)
  }))

  test(`${engine}: a side question beside an open turn counts for itself`, () => conversation(engine, async h => {
    h.cancelWith(0.4); h.play(h.answer(0.05), h.answer(0.25))
    const running = h.send(task).then(() => h.running())
    const { sessionId } = await running
    expect(credits((await h.send([...task, user("aside")])).parts)).toEqual(all(0.05))
    expect(h.prompts[1].sessionId).not.toBe(sessionId)
    // The fixture works on the session of the last prompt.
    expect(credits((await h.send(first(image))).parts)).toEqual(all(0.65))
    expect(h.total()).toBeCloseTo(0.7, 10)
  }))
}

const lateReport = (h: Conversation, value: number, then: (message: any, process: FakeACPProcess) => void) => (message: any, process: FakeACPProcess) => {
  h.report(process, message.params.sessionId, value)
  then(message, process)
}

for (const [name, late, sum] of [["during the follow-up", 0.4, 0.65], ["never", undefined, 0.25]] as const)
  test(`v2: the report of the cancelled prompt comes ${name}`, () => conversation("v2", async h => {
    silent(h); h.play(late === undefined ? h.answer(0.25) : lateReport(h, late, h.answer(0.25)), h.answer(0.1))
    await h.send(task)
    expect(credits((await h.send(first(image))).parts)).toEqual(all(sum))
    expect(credits((await h.send([...first(image), assistant("answer"), user("more")])).parts)).toEqual(all(0.1))
    expect(h.total()).toBeCloseTo(sum + 0.1, 10)
  }))

test("v2: the report of the cancelled prompt comes just before the follow-up", () => conversation("v2", async h => {
  silent(h); h.play(h.answer(0.25))
  await h.send(task)
  const sending = spyOn(h.model as any, "noteSentPdfs").mockImplementation(() => h.report(h.process(), h.running().sessionId, 0.4))
  try { expect(credits((await h.send(first(image))).parts)).toEqual(all(0.65)) } finally { sending.mockRestore() }
}))

test("v2: reports that each come one prompt too late still add up", () => conversation("v2", async h => {
  silent(h); h.play(lateReport(h, 0.4, h.call("second")), lateReport(h, 0.2, h.answer(0.1)))
  await h.send(task)
  await h.send(first(image))
  expect(credits((await h.send([...first(image), calls("second"), results({ second: image })])).parts)).toEqual(all(0.7))
  expect(h.total()).toBeCloseTo(0.7, 10)
}))

for (const late of [9, "at once", undefined] as const) for (const followed of [false, true])
  test(`v2: a turn after an interrupted one has its own credits, late report=${late}, follow-up in it=${followed}`, () => conversation("v2", async h => {
    const abort = new AbortController(), history = [...await firstTurn(h, 1), user("stop")]
    h.play((message, process) => { h.onCancel(() => process.reply(message.id, { stopReason: "cancelled" })); abort.abort() })
    expect(errors((await h.send(history, { abortSignal: abort.signal })).parts)).toEqual(["Request was cancelled by user"])
    if (late === "at once") { h.report(h.process(), h.prompts[0].sessionId, 9); await settled() }
    const start = followed ? h.call("second") : h.answer(0.5), rest = late === undefined ? lateReport(h, 0.25, h.answer(0.5)) : h.answer(0.5)
    h.play(typeof late !== "number" ? start : lateReport(h, late, start), ...followed ? [rest] : [], h.answer(0.1))
    if (late === undefined) silent(h)
    else h.cancelWith(0.25)
    history.push(user("go on"))
    let { parts } = await h.send(history)
    if (followed) {
      history.push(calls("second"), results({ second: image }))
      parts = (await h.send(history)).parts
    }
    expect(new Set(h.prompts.map(prompt => prompt.sessionId)).size).toBe(1)
    expect(credits(parts)).toEqual(all(followed ? 0.75 : 0.5))
    expect(credits((await h.send([...history, assistant("answer"), user("more")])).parts)).toEqual(all(0.1))
    expect(h.total()).toBeCloseTo(followed ? 1.85 : 1.6, 10)
  }))

/** A report as an older Kiro may send it. */
const bare = (process: FakeACPProcess, sessionId: string, value: number, duration = {}) => process.notify("_kiro.dev/metadata",
  { sessionId, contextUsagePercentage: 1, meteringUsage: [{ unit: "credit", unitPlural: "credits", value }], ...duration })

for (const values of [[0.3], [0.1, 0.3]]) test(`v2: reports without a duration count, the last one of a prompt, reports=${values.length}`, () => conversation("v2", async h => {
  const history = await firstTurn(h, 1)
  h.play((message, process) => {
    h.say(process, message.params.sessionId)
    for (const value of values) bare(process, message.params.sessionId, value)
    process.reply(message.id, { stopReason: "end_turn" })
  })
  const { parts } = await h.send([...history, user("more")])
  expect(credits(parts)).toEqual(all(0.3))
  expect(parts.at(-1).providerMetadata.kiro).toMatchObject({ credits: 0.3, creditsUnit: "credit", turnDurationMs: null })
  expect(h.total()).toBeCloseTo(1.3, 10)
}))

for (const when of ["with the reply", "during the follow-up", "one each"]) test(`v2: two reports of a cancelled prompt count once: ${when}`, () => conversation("v2", async h => {
  const both = (process: FakeACPProcess, sessionId: string) => { bare(process, sessionId, 0.1); bare(process, sessionId, 0.4, { turnDurationMs: 5 }) }
  h.onCancel(process => {
    const { id, sessionId } = h.running()
    process.reply(id, { stopReason: "cancelled" })
    if (when === "with the reply") both(process, sessionId)
    if (when === "one each") bare(process, sessionId, 0.4)
  })
  h.play((message, process) => {
    if (when === "during the follow-up") both(process, message.params.sessionId)
    if (when === "one each") bare(process, message.params.sessionId, 0.4, { turnDurationMs: 5 })
    h.answer(0.25)(message, process)
  })
  await h.send(task)
  expect(credits((await h.send(first(image))).parts)).toEqual(all(0.65))
}))

test("v2: a crash while the host runs a later tool keeps the credits of the turn", () => conversation("v2", async h => {
  h.cancelWith(0.4); h.play(h.call("second"), h.answer(0.2), h.answer(0.1))
  await h.send(task)
  await h.send(first(image))
  h.process().exit(1); await settled()
  const history = [...first(image), calls("second"), results({ second: done })], { parts } = await h.send(history)
  expect(errors(parts)).toEqual([])
  expect(h.prompts).toHaveLength(3)
  expect(credits(parts)).toEqual(all(0.6))
  expect(credits((await h.send([...history, assistant("answer"), user("more")])).parts)).toEqual(all(0.1))
  expect(h.total()).toBeCloseTo(0.7, 10)
}))

/** Kiro's reply and its report arrive in one read, so both are handled before anything waiting for the reply. */
const together = (h: Conversation, value: number) => h.onCancel(process => {
  const { id, sessionId } = h.running()
  process.stdout.write([{ id, result: { stopReason: "cancelled" } }, { method: "_kiro.dev/metadata",
    params: { sessionId, turnDurationMs: 5, meteringUsage: [{ unit: "credit", unitPlural: "credits", value }] } }]
    .map(message => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`).join(""))
})

for (const failure of ["error", "crash"]) test(`v2: a prompt that failed does not take the report of the next turn's cancelled one: ${failure}`, () => conversation("v2", async h => {
  const history = [...await firstTurn(h, 1), user("broken")]
  h.play((message, process) => failure === "crash" ? process.exit(1) : process.error(message.id, -32000, "The model is overloaded"), h.call("second"), h.answer(0.25))
  expect(errors((await h.send(history)).parts)).toHaveLength(1)
  history.push(user("look"))
  await h.send(history)
  together(h, 0.4)
  expect(credits((await h.send([...history, calls("second"), results({ second: image })])).parts)).toEqual(all(0.65))
  expect(new Set(h.prompts.map(prompt => prompt.sessionId)).size).toBe(1)
  expect(h.total()).toBeCloseTo(1.65, 10)
}))

test("v2: a late report stays with its interrupted turn when another model object goes on", () => conversation("v2", async h => {
  const abort = new AbortController(), history = [...await firstTurn(h, 1), user("stop")]
  h.play((message, process) => { h.onCancel(() => process.reply(message.id, { stopReason: "cancelled" })); abort.abort() },
    lateReport(h, 9, h.call("second")), lateReport(h, 0.4, h.answer(0.25)))
  await h.send(history, { abortSignal: abort.signal })
  const other = new KiroACPLanguageModel("model", { client: h.client, turns: h.turns, stall: { afterMs: 0 } })
  // The fixture makes its calls through the tools file of the first model object.
  Reflect.set(other, "sessionToolsFiles", Reflect.get(h.model, "sessionToolsFiles"))
  const send = async (prompt: any[]) => {
    const parts: any[] = []
    for await (const part of (await other.doStream({ tools, headers, prompt })).stream) parts.push(part)
    return parts
  }
  silent(h)
  history.push(user("look"))
  await send(history)
  expect(credits(await send([...history, calls("second"), results({ second: image })]))).toEqual(all(0.65))
  expect(new Set(h.prompts.map(prompt => prompt.sessionId)).size).toBe(1)
  expect(other.getTotalCredits()).toBeCloseTo(0.65, 10)
}))

test("v2: a stopped client remembers no interrupted turn", () => conversation("v2", async h => {
  const abort = new AbortController(), history = [...await firstTurn(h, 1), user("stop")]
  h.play((message, process) => { h.onCancel(() => process.reply(message.id, { stopReason: "cancelled" })); abort.abort() })
  await h.send(history, { abortSignal: abort.signal })
  expect(h.client.unreportedTurns.size).toBe(1)
  await h.client.stop()
  expect(h.client.unreportedTurns.size).toBe(0)
}))

test("v2: credits are also in the finish event when the last session reported nothing", () => conversation("v2", async h => {
  h.cancelWith(0.4)
  const silently = (message: any, process: FakeACPProcess) => { h.say(process, message.params.sessionId); process.reply(message.id, { stopReason: "end_turn" }) }
  h.play(h.call("second"), silently, silently)
  await h.send(task)
  await h.send(first(image))
  h.process().exit(1); await settled()
  const load = spyOn(h.client, "loadSession").mockRejectedValue(new Error("gone"))
  try {
    const { parts } = await h.send([...first(image), calls("second"), results({ second: done })])
    expect(h.client.getMetadata(h.prompts[2].sessionId)).toBeUndefined()
    expect(credits(parts)).toEqual(all(0.4))
    expect(parts.at(-1).providerMetadata).toEqual({ kiro: { turnWallMs: expect.any(Number), credits: 0.4, creditsUnit: "credit" } })
    const plain = await h.send([user("elsewhere")], { headers: { "x-session-affinity": "other", "x-opencode-session-id": "other" } })
    expect(plain.parts.at(-1).providerMetadata).toEqual({ kiro: { turnWallMs: expect.any(Number) } })
  } finally { load.mockRestore() }
}))

test("v2: nothing is left over after the process was replaced", () => conversation("v2", async h => {
  silent(h); h.play(h.answer(0.25))
  await h.send(task)
  const { sessionId } = h.running()
  await h.send(first(image))
  h.report(h.process(), sessionId, 9)
  await settled()
  await h.client.stop()
  expect(Reflect.get(h.client, "promptReports").size).toBe(0)
  h.play((message, process) => { process.notify("_kiro.dev/metadata", { sessionId: message.params.sessionId, contextUsagePercentage: 2 }); h.answer(0.1)(message, process) })
  expect(credits((await h.send([...first(image), assistant("answer"), user("more")])).parts)).toEqual(all(0.1))
  expect(h.total()).toBeCloseTo(0.35, 10)
}))

test("v2: the client keeps no reports of earlier prompts that nobody took", () => conversation("v2", async h => {
  const { sessionId } = await h.client.createSession()
  h.next((message, process) => h.answer(0.1)(message, process))
  await h.send(task)
  for (let index = 0; index < 3; index++) await h.client.prompt({ sessionId, prompt: [], onUpdate() {} })
  expect(h.client.takePromptReports(sessionId)).toHaveLength(1)
}))

test("v3: a follow-up that moves to a new session keeps the credits of the old one", () => conversation("v3", async h => {
  h.cancelWith(0.4); h.play(h.answer(0.25))
  await h.send(task)
  Reflect.get(h.client, "sessionMedia").get(h.prompts[0].sessionId).pdfChars = 26_000_000
  expect(credits((await h.send(first(pdf("tool")))).parts)).toEqual(all(0.65))
  expect(h.prompts[1].sessionId).not.toBe(h.prompts[0].sessionId)
  expect(h.total()).toBeCloseTo(0.65, 10)
}))

for (const replied of [false, true]) test(`v3: a session lost while its prompt is cancelled keeps what it reported, replied=${replied}`, () => conversation("v3", async h => {
  h.onCancel(process => {
    const { id, sessionId } = h.running()
    h.report(process, sessionId, 0.4, "aborted")
    if (replied) process.reply(id, { stopReason: "cancelled" })
    h.lose(process, sessionId)
  })
  h.play(h.answer(0.25))
  await h.send(task)
  expect(credits((await h.send(first(image))).parts)).toEqual(all(0.65))
  expect(h.prompts[1].sessionId).not.toBe(h.prompts[0].sessionId)
}))

for (const [used, sum] of [[undefined, 0.6], [0.3, 0.9]] as const) test(`v3: a rejected PDF of a tool counts all three prompts, its own usage=${used}`, () => conversation("v3", async h => {
  h.cancelWith(0.4); h.play(h.fail(used, "tool"), h.answer(0.2))
  await h.send(task)
  const { parts } = await h.send(first(pdf("tool")))
  expect(errors(parts)).toEqual([])
  expect(h.prompts.map(documents)).toEqual([0, 1, 0])
  expect(credits(parts)).toEqual(all(sum))
  expect(h.total()).toBeCloseTo(sum, 10)
}))

for (const loss of ["mode", "crash"]) for (const reported of [undefined, 0.3]) test(`v3: a replay after a lost session keeps what was reported, ${loss}, reported=${reported}`, () => conversation("v3", async h => {
  h.cancelWith(0.4)
  h.play((message, process) => {
    if (reported) h.report(process, message.params.sessionId, reported)
    if (loss === "crash") process.exit(1)
    else h.lose(process, message.params.sessionId)
  }, h.answer(0.2))
  await h.send(task)
  const { parts } = await h.send(first(image)), sum = 0.6 + (reported ?? 0)
  expect(errors(parts)).toEqual([])
  expect(h.prompts).toHaveLength(3)
  expect(credits(parts)).toEqual(all(sum))
  expect(h.total()).toBeCloseTo(sum, 10)
}))

for (const failure of ["crash", "mode", "rejection"]) test(`v3: a turn that fails while the host runs its tool keeps its credits: ${failure}`, () => conversation("v3", async h => {
  h.cancelWith(0.4); h.play(h.call("second"), h.answer(0.2))
  await h.send(task)
  const history = first(pdf("tool"))
  await h.send(history)
  const { id, sessionId } = h.running(), process = h.process()
  h.report(process, sessionId, 0.3, "failed")
  if (failure === "crash") process.exit(1)
  else if (failure === "mode") h.lose(process, sessionId)
  else process.error(id, -32000, "Password protected documents are not supported.", { errorType: "DocumentValidationError" })
  await settled()
  const { parts } = await h.send([...history, calls("second"), results({ second: done })])
  expect(errors(parts)).toEqual([])
  expect(h.prompts).toHaveLength(3)
  expect(credits(parts)).toEqual(all(0.9))
  expect(h.total()).toBeCloseTo(0.9, 10)
}))

test("v3: results that come after their prompt ended bring its credits once", () => conversation("v3", async h => {
  h.play(h.answer(0.2), h.answer(0.1))
  await h.send(task)
  h.report(h.process(), h.running().sessionId, 0.4); h.settle(); await settled()
  expect(credits((await h.send(first(done))).parts)).toEqual(all(0.6))
  expect(credits((await h.send([...first(done), assistant("answer"), user("next")])).parts)).toEqual(all(0.1))
  expect(h.total()).toBeCloseTo(0.7, 10)
}))

for (const interrupted of [false, true]) test(`v3: late results used beside a busy session bring the credits of their prompt once, interrupted=${interrupted}`, () => conversation("v3", async h => {
  const abort = new AbortController()
  await h.send(task)
  h.report(h.process(), h.running().sessionId, 0.4); h.settle(); await settled()
  let finish!: () => void
  h.play((message, process) => { finish = () => h.answer(0.05)(message, process) }, (message, process) => {
    if (!interrupted) return h.answer(0.2)(message, process)
    h.onCancel(() => { h.report(process, message.params.sessionId, 0.2, "aborted"); process.reply(message.id, { stopReason: "cancelled" }) })
    abort.abort()
  }, h.answer(0.1))
  const other = h.send([...task, user("side remark")])
  // A side request that ends without a prompt shows its parts here instead of waiting for ever.
  while (h.prompts.length < 2) expect(await Promise.race([settled(), other])).toBeUndefined()
  const late = (await h.send(first(done), { abortSignal: abort.signal })).parts
  expect(h.prompts[2].sessionId).not.toBe(h.prompts[1].sessionId)
  expect(credits(late)).toEqual(interrupted ? [undefined, undefined, undefined] : all(0.6))
  finish()
  expect(credits((await other).parts)).toEqual(all(0.05))
  expect(credits((await h.send([...first(done), assistant("answer"), user("next")])).parts)).toEqual(all(0.1))
  expect(h.total()).toBeCloseTo(interrupted ? 0.15 : 0.75, 10)
}))

test("v3: a turn whose session another request took over reports the credits of its ended prompt", () => conversation("v3", async h => {
  let other: ReturnType<typeof h.send> | undefined
  await h.send(task)
  h.play(h.answer(0.05), h.answer(0.2), h.answer(0.1))
  const steer = spyOn(h.client, "steer").mockImplementation(async () => {
    other = h.send([...task, user("another question")])
    h.report(h.process(), h.running().sessionId, 0.4); h.settle(); await settled()
    return false
  })
  try {
    const history = [...first(done), user("also this")]
    expect(credits((await h.send(history)).parts)).toEqual(all(0.6))
    expect(credits((await other!).parts)).toEqual(all(0.05))
    expect(credits((await h.send([...history, assistant("answer"), user("next")])).parts)).toEqual(all(0.1))
    expect(h.total()).toBeCloseTo(0.75, 10)
  } finally { steer.mockRestore() }
}))

/** A turn with one follow-up (0.4) that then called two tools and was lost. */
async function lostWithTwoCalls(h: Conversation) {
  h.cancelWith(0.4); h.play((_, process) => { h.announce(["a", "b"], process); void h.hold("a"); void h.hold("b") })
  await h.send(task)
  await h.send(first(image))
  h.process().exit(1); await settled()
  return [...first(image), calls("a", "b")]
}

for (const engine of engines) {
  test(`${engine}: calls of a lost turn that are replayed one after the other count its credits once`, () => conversation(engine, async h => {
    const history = await lostWithTwoCalls(h)
    h.play(h.answer(0.2), h.answer(0.3))
    expect(credits((await h.send([...history, results({ a: done })])).parts)).toEqual(all(0.6))
    expect(credits((await h.send([...history, results({ a: done, b: done })])).parts)).toEqual(all(0.3))
    expect(h.prompts).toHaveLength(4)
    expect(h.total()).toBeCloseTo(0.9, 10)
  }))

  test(`${engine}: a replay that failed leaves the credits to the next try`, () => conversation(engine, async h => {
    const history = [...await lostWithTwoCalls(h), results({ a: done, b: done })]
    h.play((message, process) => process.error(message.id, -32000, "The model is overloaded"), h.answer(0.2))
    expect(errors((await h.send(history)).parts)).toHaveLength(1)
    expect(credits((await h.send(history)).parts)).toEqual(all(0.6))
    expect(h.total()).toBeCloseTo(0.6, 10)
  }))
}

test("v3: a prompt that was refused before it was sent does not count the one before again", () => conversation("v3", async h => {
  const history = [...await firstTurn(h, 5), user("more")]
  h.play(h.answer(0.2))
  const sending = spyOn(h.model as any, "noteSentPdfs").mockImplementationOnce(() => h.process().exit(1))
  try {
    const { parts } = await h.send(history)
    expect(errors(parts)).toEqual([])
    expect(credits(parts)).toEqual(all(0.2))
    expect(h.total()).toBeCloseTo(5.2, 10)
  } finally { sending.mockRestore() }
}))

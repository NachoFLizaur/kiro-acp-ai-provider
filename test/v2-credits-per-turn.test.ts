import { expect, test } from "bun:test"
import { getQuota } from "../src/kiro-quota"
import { calls, heldCallsFixture, results, user } from "./held-calls-fixture"
import { assistant } from "./helpers/ordinary-sequences"

const credit = (value: unknown) => ({ unit: "credit", unitPlural: "credits", value })
const requests = [0.1821, 0.1191, 0.5973, 0.2387, 0.2049].map(credit)
const kiroOf = (parts: any[], type: string) => parts.findLast(part => part.type === type)?.providerMetadata?.kiro

/** A conversation on Kiro 2 whose turns report `metering` as Kiro does: shortly before the prompt ends. */
async function conversation() {
  const h = await heldCallsFixture("v2", ["c1"])
  const report = (sessionId: string, meteringUsage?: unknown) => h.processes[0]!.notify("_kiro.dev/metadata",
    { sessionId, contextUsagePercentage: 1, turnDurationMs: 5, ...(meteringUsage ? { meteringUsage } : {}) })
  const say = (sessionId: string) => {
    for (const [sessionUpdate, text] of [["agent_thought_chunk", "thinking"], ["agent_message_chunk", "answer"]])
      h.processes[0]!.notify("session/update", { sessionId, update: { sessionUpdate, content: { type: "text", text } } })
  }
  const turn = async (metering: unknown, prompt = [user("more")], headers = {}) => {
    h.next((message, process) => {
      say(message.params.sessionId)
      report(message.params.sessionId)
      if (metering) report(message.params.sessionId, metering)
      process.reply(message.id, { stopReason: "end_turn" })
    })
    return (await h.send(prompt, { headers })).parts
  }
  return { ...h, report, say, turn, total: () => h.model.getTotalCredits() }
}
/** The same with its first turn, which calls a tool, already finished. */
async function afterTools() {
  const h = await conversation(), task = [user("task")]
  const first = (await h.send(task)).parts, session = h.prompts[0].sessionId
  const open = h.processes[0]!.messages.find(message => message.method === "session/prompt")!
  const rest = h.send([...task, calls("c1"), results({ c1: { type: "text", value: "RESULT" } })])
  await h.responses.get("c1")
  h.say(session); h.report(session); h.report(session, requests)
  h.processes[0]!.reply(open.id, { stopReason: "end_turn" })
  return { ...h, first, session, last: (await rest).parts }
}

test("a turn with a tool call reports the credits of all its requests once, with its last stream", async () => {
  const h = await afterTools()
  try {
    expect(h.first.at(-1).finishReason.unified).toBe("tool-calls")
    expect(h.first.filter(part => part.providerMetadata?.kiro?.credits !== undefined)).toEqual([])
    for (const type of ["reasoning-end", "text-end", "finish"]) {
      expect(kiroOf(h.last, type).credits).toBeCloseTo(1.3421, 10)
      expect(kiroOf(h.last, type).creditsUnit).toBe("credit")
    }
    expect(h.total()).toBeCloseTo(1.3421, 10)
  } finally { await h.dispose() }
})

test("turns add up, and a turn does not count the entries of the one before", async () => {
  const h = await afterTools()
  try {
    const parts = await h.turn([credit(0.1), credit(0.2)])
    expect(kiroOf(parts, "finish").credits).toBeCloseTo(0.3, 10)
    expect(h.total()).toBeCloseTo(1.6421, 10)
    // Kiro reports the context first, without credits.
    const unknown = await h.turn(undefined)
    expect(kiroOf(unknown, "finish").credits).toBeNull()
    expect(kiroOf(unknown, "text-end")).toBeUndefined()
    expect(h.total()).toBeCloseTo(1.6421, 10)
  } finally { await h.dispose() }
})

test("credits that arrive after a cancelled turn are not added to the next one", async () => {
  const h = await afterTools()
  try {
    const abort = new AbortController()
    h.next((message, process) => {
      h.onCancel(() => { process.reply(message.id, { stopReason: "cancelled" }); h.report(message.params.sessionId, [credit(9)]) })
      abort.abort()
    })
    await h.send([user("stop")], { abortSignal: abort.signal })
    await Bun.sleep(20)
    expect(h.total()).toBeCloseTo(1.3421, 10)
    await h.turn([credit(0.5)])
    expect(h.total()).toBeCloseTo(1.8421, 10)
  } finally { await h.dispose() }
})

test("credits of a cancelled turn that arrive during the next one are not added to it", async () => {
  const h = await afterTools()
  try {
    const abort = new AbortController()
    h.next((message, process) => {
      h.onCancel(() => process.reply(message.id, { stopReason: "cancelled" }))
      abort.abort()
    })
    await h.send([user("stop")], { abortSignal: abort.signal })
    h.next((message, process) => {
      const { sessionId } = message.params
      h.report(sessionId, [credit(9)]); h.say(sessionId); h.report(sessionId, [credit(0.5)])
      process.reply(message.id, { stopReason: "end_turn" })
    })
    expect(kiroOf((await h.send([user("more")])).parts, "finish").credits).toBe(0.5)
    expect(h.total()).toBeCloseTo(1.8421, 10)
  } finally { await h.dispose() }
})

test("other units are ignored", async () => {
  const h = await conversation()
  try {
    const parts = await h.send([user("task")]).then(() => h.turn([{ unit: "token", value: 1000 }, credit(0.25), { unit: "token", value: -1 }, credit(0.5)]))
    expect(kiroOf(parts, "text-end")).toEqual({ credits: 0.75, creditsUnit: "credit" })
  } finally { await h.dispose() }
})

for (const [name, bad] of Object.entries({ "negative": [credit(-0.1)], "not a number": [credit("0.1")], "missing": [credit(undefined)],
  "infinite": [credit(Infinity)], "too large in sum": [credit(Number.MAX_VALUE), credit(Number.MAX_VALUE)] }))
  test(`one entry that is ${name} leaves the credits of the turn unknown`, async () => {
    const h = await afterTools()
    try {
      const metering = [credit(0.1), ...bad], sessionId = h.session
      h.next((message, process) => {
        h.say(sessionId); h.report(sessionId)
        // Set directly, because JSON cannot carry every value.
        const metadata = Reflect.get(h.client, "metadata")
        metadata.set(sessionId, { ...metadata.get(sessionId), meteringUsage: metering })
        Reflect.get(h.client, "promptReports").set(sessionId, [metering])
        process.reply(message.id, { stopReason: "end_turn" })
      })
      const { parts } = await h.send([user("more")])
      expect(kiroOf(parts, "text-end")).toBeUndefined()
      expect(kiroOf(parts, "reasoning-end")).toBeUndefined()
      expect(kiroOf(parts, "finish")).toMatchObject({ credits: null, creditsUnit: null })
      expect(h.total()).toBeCloseTo(1.3421, 10)
      expect(await getQuota({ client: h.client })).toMatchObject({ sessionCredits: 0, metering })
    } finally { await h.dispose() }
  })

test("the quota adds the last turn of every session, and keeps the entries as reported", async () => {
  const h = await afterTools()
  try {
    await h.turn([credit(0.1), credit(0.2), credit(0.4)], [user("elsewhere")],
      { "x-session-affinity": "other", "x-opencode-session-id": "other-host" })
    expect(new Set(h.prompts.map((prompt: any) => prompt.sessionId)).size).toBe(2)
    const quota = await getQuota({ client: h.client })
    expect(quota.sessionCredits).toBeCloseTo(2.0421, 10)
    expect(quota.metering).toEqual([credit(0.1), credit(0.2), credit(0.4)] as any)
    expect(h.client.getMetadata(h.session)?.meteringUsage).toEqual(requests as any)
  } finally { await h.dispose() }
})

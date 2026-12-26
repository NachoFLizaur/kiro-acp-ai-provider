import { afterAll, beforeAll, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { loadPersistedSession } from "../src/session-storage"
import { calls, heldCallsFixture, PNG, results, tools, user } from "./held-calls-fixture"
import { deadline } from "./v3-call-fixture"
import { acceptDocuments, v3Harness, type FakeACPProcess } from "./v3-fixtures"

let refuseDocuments: () => void
beforeAll(() => { refuseDocuments = acceptDocuments() })
afterAll(() => refuseDocuments())

const LIMIT = 26_000_000
const bytes = (id: string, size = 0) => Buffer.concat([Buffer.from(`%PDF-1.7\n${id}\n`), Buffer.alloc(size)])
const docName = (id: string, size = 0) => `${id}-${createHash("sha256").update(bytes(id, size)).digest("hex").slice(0, 16)}`
const text = (value: string) => ({ type: "text", text: value })
const pdf = (id = "one", size = 0): any => ({ type: "file", mediaType: "application/pdf", filename: `${id}.pdf`, data: bytes(id, size) })
const png: any = { type: "file", mediaType: "image/png", data: PNG.data }
const say = (...parts: any[]): any => ({ role: "user", content: parts.map(part => typeof part === "string" ? text(part) : part) })
const answer: any = { role: "assistant", content: [text("ok")] }
const headers = { "x-session-affinity": "conversation", "x-opencode-session-id": "host" }
const ids = (prompt: any[]) => prompt.filter(block => block.type === "resource").map(({ resource }) => resource.uri.slice("attachment:///".length, -".pdf".length))
const shown = (prompt: any[]) => prompt.map(block => block.text ?? "").join("\n")
const errors = (parts: any[]) => parts.flatMap(part => part.type === "error" ? [part.error] : [])
const warnings = (parts: any[]) => parts.flatMap(part => part.type === "stream-start" ? part.warnings : [])
const reply = (message: any, process: FakeACPProcess) => {
  process.notify("session/update", { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "ok" } } })
  process.reply(message.id, { stopReason: "end_turn" })
}
/** Let a session count as holding this much. */
const fill = (client: any, session: string, pdfChars: number, imageChars = 0) => {
  Object.assign(Reflect.get(client, "sessionMedia").get(session), { pdfChars, imageChars })
}

async function conversation(run: (h: ReturnType<typeof open>) => Promise<void>, settings: { sessionId?: string } = {}) {
  const h = open(settings)
  try { await run(h) } finally { await h.dispose() }
}
function open(settings: { sessionId?: string }) {
  const h = v3Harness(), sent: Array<{ session: string; prompt: any[] }> = []
  let next = reply
  h.handle((message, process) => {
    if (message.method !== "session/prompt") return
    sent.push({ session: message.params.sessionId, prompt: message.params.prompt })
    next(message, process)
    return true
  })
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 }, ...settings })
  return { ...h, sent, model, next(fn: typeof next) { next = fn },
    async ask(prompt: any[], extra: any = headers) {
      const parts: any[] = [], count = sent.length
      for await (const part of (await model.doStream({ prompt, headers: extra, tools })).stream) parts.push(part)
      return { parts, sent: sent.slice(count), errors: errors(parts), warnings: warnings(parts) }
    } }
}

test("a PDF that would pass the limit goes to a new session with the history", () => conversation(async h => {
  const large = [1, 2, 3, 4].map(id => pdf(String(id), 4_400_000)), first = [say("read", ...large)]
  const [{ session }] = (await h.ask(first)).sent as any
  const second = [...first, answer, say("and this", pdf("five", 4_400_000))], got = await h.ask(second)
  expect(got.errors).toEqual([])
  expect(got.warnings).toEqual([])
  expect(got.sent).toHaveLength(1)
  expect(got.sent[0]!.session).not.toBe(session)
  expect(ids(got.sent[0]!.prompt)).toEqual([docName("five", 4_400_000)])
  expect(shown(got.sent[0]!.prompt)).toContain('User: read\n[PDF "1.pdf": no longer attached; open or attach it again to read it]')
  expect(h.processes[0]!.messages.filter(message => message.method === "session/close" && message.params.sessionId === session)).toHaveLength(1)
  const later = await h.ask([...second, answer, user("more")])
  expect(later.sent).toEqual([{ session: got.sent[0]!.session, prompt: [text("more")] }])
}))

for (const [name, held, parts, moves] of [
  ["a PDF within the limit", [LIMIT - 1_000, 0], [pdf()], false], ["a PDF beside images", [0, LIMIT - 1], [pdf()], true],
  ["an image in a session with a PDF", [1_000, LIMIT - 1_001], [png], true], ["an image in a session without a PDF", [0, LIMIT * 2], [png], false],
  ["text only", [LIMIT * 2, 0], [], false], ["a refused PDF", [LIMIT, 0], [{ ...pdf(), data: "bm8=" }], false],
] as Array<[string, [number, number], any[], boolean]>) test(`a session at its limit: ${name}, new session=${moves}`, () => conversation(async h => {
  const [{ session }] = (await h.ask([user("hello")])).sent as any
  fill(h.client, session, ...held)
  const got = await h.ask([user("hello"), answer, say("next", ...parts)])
  expect(got.errors).toEqual([])
  expect(got.sent).toHaveLength(1)
  expect(got.sent[0]!.session !== session).toBe(moves)
}))

test("the limit of one prompt is applied once and does not move the request again", () => conversation(async h => {
  const [{ session }] = (await h.ask([user("hello")])).sent as any
  fill(h.client, session, LIMIT)
  const got = await h.ask([user("hello"), answer, say("next", ...[1, 2, 3, 4, 5].map(id => pdf(String(id), 4_400_000)))])
  expect(got.sent).toHaveLength(1)
  expect(ids(got.sent[0]!.prompt)).toHaveLength(4)
  expect(got.warnings).toHaveLength(1)
  expect(got.sent[0]!.session).not.toBe(session)
}))

test("a restart keeps the count, because Kiro replays the documents", () => conversation(async h => {
  const first = [user("hello")], [{ session }] = (await h.ask(first)).sent as any
  await h.client.stop()
  h.handle((message, process) => {
    if (message.method === "session/load") for (let index = 0; index < 5; index++) process.notify("session/update", { sessionId: session, update: {
      sessionUpdate: "user_message_chunk", content: { type: "resource", resource: { uri: "x", mimeType: "application/pdf", blob: "A".repeat(5_199_999) } } } })
    if (message.method !== "session/prompt") return
    h.sent.push({ session: message.params.sessionId, prompt: message.params.prompt }); reply(message, process); return true
  })
  const got = await h.ask([...first, answer, say("next", pdf())])
  expect(h.processes.at(-1)!.messages.filter(message => message.method === "session/load")).toHaveLength(1)
  expect(got.sent).toHaveLength(1)
  expect(got.sent[0]!.session).not.toBe(session)
}))

for (const keyed of [true, false]) test(`an explicit session moves with its history and the next call follows, affinity=${keyed}`, () => conversation(async h => {
  const extra = keyed ? headers : {}
  await h.ask([user("hello")], extra)
  fill(h.client, "explicit", LIMIT)
  const second = [user("hello"), answer, say("next", pdf())], got = await h.ask(second, extra)
  expect(got.sent[0]!.session).not.toBe("explicit")
  expect(shown(got.sent[0]!.prompt)).toContain("User: hello")
  expect((await h.ask([...second, answer, user("more")], extra)).sent).toEqual([{ session: got.sent[0]!.session, prompt: [text("more")] }])
}, { sessionId: "explicit" }))

test("an explicit session whose history only Kiro has is not given up for a PDF", () => conversation(async h => {
  await h.ask([user("hello")], {})
  fill(h.client, "explicit", LIMIT)
  const got = await h.ask([say("next", pdf())], {}), reason = "this conversation has no room for more PDFs"
  expect(got.sent).toEqual([{ session: "explicit", prompt: [text(`next\nThe PDF "one.pdf" was not delivered to you: ${reason}. Tell the user that you can't read it, and why.`)] }])
  expect(got.warnings).toEqual([{ type: "unsupported", feature: "PDF input", details: `The PDF "one.pdf" was not sent to the model: ${reason}.` }])
}, { sessionId: "explicit" }))

const noRoom = "this conversation has no room for more PDFs"
const toolFile = (id: string, ...beside: any[]) => ({ type: "content", value: [text("done"), ...beside,
  { type: "file-data", mediaType: "application/pdf", filename: `${id}.pdf`, data: bytes(id).toString("base64") }] })
const note = (id: string) => `The PDF "${id}.pdf" was not delivered to you: ${noRoom}. Tell the user that you can't read it, and why.`
const warned = (...names: string[]) => names.map(id => ({ type: "unsupported", feature: "PDF input", details: `The PDF "${id}.pdf" was not sent to the model: ${noRoom}.` }))

/** A tool turn in a configured session that already holds this much; the request has only the given messages before it. */
async function explicitTurn(earlier: any[], held: number, run: (h: Awaited<ReturnType<typeof heldCallsFixture>>, send: (...rest: any[]) => Promise<any>) => Promise<void>) {
  const h = await heldCallsFixture("v3", ["call"])
  Reflect.get(h.model, "config").sessionId = "explicit"
  h.next(reply)
  try {
    await h.send([...earlier, user("task")], { headers: {} })
    expect(h.prompts[0].sessionId).toBe("explicit")
    fill(h.client, "explicit", held)
    await run(h, (...rest) => h.send([...earlier, user("task"), calls("call"), ...rest], { headers: {} }))
  } finally { await h.dispose() }
}

test("a tool's PDF does not cost an explicit session the history that only Kiro has, and the turn goes on", () => explicitTurn([], LIMIT, async (h, send) => {
  const resumed = send(results({ call: toolFile("tool") })), response = await h.responses.get("call")
  h.settle()
  const { parts } = await resumed
  expect(response).toEqual({ status: "success", result: `${note("tool")}\ndone` })
  expect(h.prompts).toHaveLength(1)
  expect(h.cancelled).toEqual([])
  expect(warnings(parts)).toEqual(warned("tool"))
}))

for (const steered of [false, true]) test(`the images of a tool still reach a full explicit session, new user file=${steered}`, () => explicitTurn([], LIMIT, async (h, send) => {
  const { parts } = await send(results({ call: toolFile("tool", PNG) }), ...steered ? [say("also", pdf("more"))] : [])
  expect(h.prompts.map(({ sessionId, prompt }) => [sessionId, ids(prompt)])).toEqual([["explicit", []], ["explicit", []]])
  expect(h.prompts[1].prompt.filter((block: any) => block.type === "image")).toHaveLength(1)
  expect(shown(h.prompts[1].prompt)).toContain(note("tool"))
  expect(warnings(parts)).toEqual(warned("tool", ...steered ? ["more"] : []))
}))

test("a new image does not cost a full explicit session its history either", () => conversation(async h => {
  await h.ask([user("hello")], {})
  fill(h.client, "explicit", LIMIT)
  const got = await h.ask([say("look", png)], {})
  expect(got.sent.map(({ session, prompt }) => [session, prompt.length])).toEqual([["explicit", 2]])
}, { sessionId: "explicit" }))

test("an explicit session takes the PDFs it has room for", () => explicitTurn([], LIMIT - bytes("tool").toString("base64").length, async (h, send) => {
  await send(results({ call: toolFile("tool") }), say("also", pdf("more")))
  expect(h.prompts.map(({ sessionId, prompt }) => [sessionId, ids(prompt)])).toEqual([["explicit", []], ["explicit", [docName("tool")]]])
  expect(shown(h.prompts[1].prompt)).toContain(note("more"))
}))

for (const inside of [true, false]) test(`a late PDF does not cost an explicit session its history, inside the result=${inside}`, () => explicitTurn([], LIMIT, async (h, send) => {
  h.settle(); await Bun.sleep(5)
  const { parts } = await send(...inside ? [results({ call: toolFile("tool") })]
    : [results({ call: { type: "text", value: "done" } }), say("Attached media from tool result:", pdf("tool"))])
  expect(h.prompts.map(({ sessionId, prompt }) => [sessionId, ids(prompt)])).toEqual([["explicit", []], ["explicit", []]])
  expect(shown(h.prompts[1].prompt)).toContain(note("tool"))
  expect(warnings(parts)).toEqual(warned("tool"))
}))

test("an explicit session with its history in the request still moves for a tool's PDF", () => explicitTurn([user("hello"), answer], LIMIT, async (h, send) => {
  const { parts } = await send(results({ call: toolFile("tool") }))
  expect(h.prompts).toHaveLength(2)
  expect(h.prompts[1].sessionId).not.toBe("explicit")
  expect(ids(h.prompts[1].prompt)).toEqual([docName("tool")])
  expect(shown(h.prompts[1].prompt)).toContain("User: hello")
  expect(warnings(parts)).toEqual([])
}))

for (const steered of [false, true]) test(`a PDF of the open question that no longer fits after a move is explained, new user text=${steered}`, async () => {
  const h = await heldCallsFixture("v3", ["call"])
  h.next(reply)
  try {
    const question = say("compare", ...["1", "2", "3", "4"].map(id => pdf(id, 4_400_000)))
    await h.send([question])
    const { parts } = await h.send([question, calls("call"), results({ call: { type: "content", value: [
      { type: "file-data", mediaType: "application/pdf", filename: "tool.pdf", data: bytes("tool", 4_400_000).toString("base64") }] } }), ...steered ? [user("be brief")] : []])
    const reason = "the PDFs and images of this message are too large together", left = steered ? "4" : "tool"
    expect(ids(h.prompts[1].prompt)).toEqual((steered ? ["tool", "1", "2", "3"] : ["1", "2", "3", "4"]).map(id => docName(id, 4_400_000)))
    expect(shown(h.prompts[1].prompt)).toContain(`The PDF "${left}.pdf" was not delivered to you: ${reason}. `)
    expect(warnings(parts)).toEqual([{ type: "unsupported", feature: "PDF input", details: `The PDF "${left}.pdf" was not sent to the model: ${reason}.` }])
  } finally { await h.dispose() }
})

for (const steered of [false, true]) test(`a PDF of a tool that would pass the limit goes to a new session, new user file=${steered}`, async () => {
  const h = await heldCallsFixture("v3", ["call"])
  h.next(reply)
  try {
    const question = say("compare", pdf("user"))
    await h.send([question])
    fill(h.client, h.prompts[0].sessionId, LIMIT)
    const { parts } = await h.send([question, calls("call"), results({ call: { type: "content", value: [
      text("done"), PNG, { type: "file-data", mediaType: "application/pdf", filename: "tool.pdf", data: bytes("tool").toString("base64") }] } }), ...steered ? [say("also", pdf("more"))] : []])
    expect(errors(parts)).toEqual([])
    expect(h.prompts).toHaveLength(2)
    expect(h.prompts[1].sessionId).not.toBe(h.prompts[0].sessionId)
    expect(ids(h.prompts[1].prompt)).toEqual(steered ? [docName("more"), docName("tool"), docName("user")] : [docName("user"), docName("tool")])
    expect(h.prompts[1].prompt.filter((block: any) => block.type === "image")).toHaveLength(1)
    expect(shown(h.prompts[1].prompt).split("is attached as document")).toHaveLength(steered ? 4 : 3)
    expect(shown(h.prompts[1].prompt)).toContain("Tool output:\ndone")
    expect(loadPersistedSession(h.cwd, "conversation")?.kiroSessionId).toBe(h.prompts[1].sessionId)
  } finally { await h.dispose() }
})

test("a late result with a PDF moves too, and nothing Kiro wrote is lost", async () => {
  const h = await heldCallsFixture("v3", ["call"])
  h.next(reply)
  try {
    await h.send([user("task")])
    const { sessionId } = h.prompts[0]
    h.processes[0]!.notify("session/update", { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "LATE OUTPUT" } } })
    h.settle(); await Bun.sleep(5)
    fill(h.client, sessionId, LIMIT)
    const { parts } = await h.send([user("task"), calls("call"), results({ call: { type: "content", value: [
      { type: "file-data", mediaType: "application/pdf", filename: "tool.pdf", data: bytes("tool").toString("base64") }] } })])
    expect(errors(parts)).toEqual([])
    expect(h.prompts).toHaveLength(2)
    expect(h.prompts[1].sessionId).not.toBe(sessionId)
    expect(ids(h.prompts[1].prompt)).toEqual([docName("tool")])
    expect(parts.filter(part => part.type === "text-delta").map(part => part.delta).join("|")).toBe("LATE OUTPUT|ok")
    expect(Reflect.get(h.model, "parkedTurns").size).toBe(0)
  } finally { await h.dispose() }
})

test("a PDF sent while a tool ran moves with the next message and is sent once", async () => {
  const h = await heldCallsFixture("v3", ["call"])
  h.next(reply)
  try {
    await h.send([user("task")])
    const history = [user("task"), calls("call"), results({ call: { type: "text", value: "done" } }), say("also", pdf())]
    const resumed = h.send(history); await h.responses.get("call"); h.settle(); await resumed
    fill(h.client, h.prompts[0].sessionId, LIMIT)
    const next = [...history, answer, user("next")]
    await h.send(next)
    expect(h.prompts).toHaveLength(2)
    expect(h.prompts[1].sessionId).not.toBe(h.prompts[0].sessionId)
    expect(ids(h.prompts[1].prompt)).toEqual([docName("one")])
    expect(shown(h.prompts[1].prompt).split("is attached as document")).toHaveLength(2)
    await h.send([...next, answer, user("last")])
    expect(h.prompts[2]).toEqual({ sessionId: h.prompts[1].sessionId, prompt: [text("last")] })
  } finally { await h.dispose() }
})

test("a tool file that fills the session takes along what was sent while an earlier tool ran", async () => {
  const h = await heldCallsFixture("v3", ["call"])
  try {
    await h.send([user("task")])
    const history = [user("task"), calls("call"), results({ call: { type: "text", value: "done" } }), say("also", pdf())]
    const resumed = h.send(history); await h.responses.get("call"); h.settle(); await resumed
    h.next((_, process) => { h.announce(["second"], process); void h.hold("second") })
    const next = [...history, answer, user("next")]
    await h.send(next)
    fill(h.client, h.prompts[1].sessionId, LIMIT)
    h.next(reply)
    await h.send([...next, calls("second"), results({ second: { type: "content", value: [
      { type: "file-data", mediaType: "application/pdf", filename: "tool.pdf", data: bytes("tool").toString("base64") }] } })])
    expect(h.prompts.map(({ prompt }) => ids(prompt))).toEqual([[], [docName("one")], [docName("tool"), docName("one")]])
    expect(h.prompts[2].sessionId).not.toBe(h.prompts[1].sessionId)
  } finally { await h.dispose() }
})

test("a side turn leaves the full session of its conversation alone", async () => {
  const h = await heldCallsFixture("v3", ["call"])
  h.next(reply)
  try {
    await h.send([say("task", pdf())])
    const { sessionId } = h.prompts[0]
    fill(h.client, sessionId, LIMIT)
    await h.send([say("task", pdf()), say("aside", pdf("two"))])
    expect(h.prompts[1].sessionId).not.toBe(sessionId)
    expect(loadPersistedSession(h.cwd, "conversation")?.kiroSessionId).toBe(sessionId)
    expect(h.client.getIPCServer()!.hasPendingCall("call")).toBe(true)
    expect(h.client.getSessionMedia(sessionId)?.pdfChars).toBe(LIMIT)
  } finally { await h.dispose() }
})

for (const message of ["Input is too long for the selected model. (Request ID: x)", "Request body too large", "CONTENT_LENGTH_EXCEEDS_THRESHOLD"])
  for (const held of [true, false]) test(`too much text is not retried and names the cause, PDF=${held}: ${message}`, () => conversation(async h => {
    h.next((request, process) => process.error(request.id, -32000, message, { errorType: "ValidationError", requestId: "x" }))
    const first = [say("read", ...held ? [pdf()] : [])], got = await h.ask(first)
    expect(got.sent).toHaveLength(1)
    expect(got.errors.map(error => [error.message, error.code, error.data])).toEqual([held
      ? ["Input is too long for the selected model: this conversation with its PDFs does not fit into one request. Compact it or start a new session.", -32000, { errorType: "ValidationError" }]
      : [message, -32000, { errorType: "ValidationError", requestId: "x" }]])
    h.next(reply)
    expect((await h.ask([...first, user("next")])).sent[0]!.session === got.sent[0]!.session).toBe(!held)
  }))

for (const history of [true, false]) test(`too much text closes an explicit session only if the request has its history, history=${history}`, () => conversation(async h => {
  const first = [say("read", pdf())], [{ session }] = (await h.ask(first)).sent as any
  h.next((request, process) => process.error(request.id, -32000, "Input is too long for the selected model.", { errorType: "ValidationError" }))
  const prompt = [...history ? [...first, answer] : [], user("more")], extra = history ? headers : {}, got = await h.ask(prompt, extra)
  expect(got.errors[0].message).toStartWith("Input is too long for the selected model")
  h.next(reply)
  const next = await h.ask(prompt, extra)
  expect(next.errors).toEqual([])
  expect(next.sent).toHaveLength(1)
  expect(next.sent[0]!.session === session).toBe(!history)
  if (!history) expect(next.sent[0]!.prompt).toEqual([text("more")])
}, { sessionId: "configured" }))

test("a client survives the load of a session with 41 MB of documents", () => conversation(async h => {
  const blob = "A".repeat(5_870_000), lines = Array.from({ length: 7 }, () => JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {
    sessionId: "big", update: { sessionUpdate: "user_message_chunk", content: { type: "resource", resource: { uri: "attachment:///a.pdf", mimeType: "application/pdf", blob } } } } }) + "\n")
  await h.client.start()
  h.handle((message, process) => {
    if (message.method !== "session/load") return
    void (async () => {
      const data = Buffer.from(lines.join(""))
      for (let start = 0; start < data.length; start += 65_536)
        if (!process.stdout.write(data.subarray(start, start + 65_536))) await new Promise(resolve => process.stdout.once("drain", resolve))
      const mode = message.params._meta.kiro.modeId
      process.notify("_kiro/tools/didChange", { sessionId: "big", tags: message.params.mcpServers.map((server: any) => ({ tag: `@${server.name}/echo`, source: "mcp" })) })
      process.reply(message.id, { sessionId: "big", modes: { currentModeId: mode, availableModes: [] }, models: { currentModelId: "model", availableModels: [] },
        configOptions: [{ id: "mode", currentValue: mode, options: [] }] })
    })()
    return true
  })
  await deadline(h.client.loadSession("big"), 10_000)
  expect(h.client.getSessionMedia("big")).toEqual({ pdfChars: 7 * blob.length, imageChars: 0, loaded: true })
  expect(h.client.isRunning()).toBe(true)
}), 15_000)

test("an interruption while the conversation moves sends nothing, and the next message has the history", () => conversation(async h => {
  const [{ session }] = (await h.ask([user("hello")])).sent as any, abort = new AbortController()
  fill(h.client, session, LIMIT)
  const create = h.client.createSessionWithToolsPath.bind(h.client)
  h.client.createSessionWithToolsPath = async path => { abort.abort(); return create(path) }
  const second = [user("hello"), answer, say("next", pdf())], parts: any[] = []
  for await (const part of (await h.model.doStream({ prompt: second, headers, tools, abortSignal: abort.signal })).stream) parts.push(part)
  expect(errors(parts).map(error => error.message)).toEqual(["Request was cancelled by user"])
  expect(h.sent).toHaveLength(1)
  h.client.createSessionWithToolsPath = create
  const got = await h.ask([...second, user("again")])
  expect(shown(got.sent[0]!.prompt)).toContain("User: hello")
  expect(ids(got.sent[0]!.prompt)).toEqual([docName("one")])
}))

test("two requests on one full session are both answered, and it moves once", () => conversation(async h => {
  const [{ session }] = (await h.ask([user("hello")])).sent as any
  fill(h.client, session, LIMIT)
  const got = await Promise.all(["two", "three"].map(id => h.ask([user("hello"), answer, say(id, pdf(id))])))
  expect(got.flatMap(({ errors }) => errors)).toEqual([])
  expect(h.sent.slice(1).flatMap(({ prompt }) => ids(prompt)).sort()).toEqual([docName("three"), docName("two")])
  expect(h.sent.slice(1).map(sent => sent.session)).not.toContain(session)
  expect(h.processes[0]!.messages.filter(message => message.method === "session/close" && message.params.sessionId === session)).toHaveLength(1)
}))

const summarized = (kind: string, compaction?: unknown, summarization: unknown = { status: "success" }) =>
  ({ sessionUpdate: "session_info_update", _meta: { kiro: { kind, summarization, ...(compaction ? { compaction } : {}) } } })
const byHand = { compactionId: "a", trigger: "manual", tokensBefore: 25_969, decidedBy: "kas" }, byKiro = { compactionId: "b", tier: "summary", decidedBy: "kas" }
const lastResort = { compactionId: "c", tier: "brute_force", decidedBy: "kas" }

for (const [name, update, empties] of [
  ["by hand", summarized("summarization_completed", byHand), true], ["by Kiro", summarized("summarization_completed", byKiro), true],
  ["without details", summarized("summarization_completed", undefined, undefined), true], ["as a last resort", summarized("summarization_completed", lastResort), false],
  ["without success", summarized("summarization_completed", byKiro, { status: "error" }), false], ["not finished", summarized("summarization_started", byKiro), false],
] as Array<[string, unknown, boolean]>) test(`a compaction ${name} empties the count of its session=${empties}`, () => conversation(async h => {
  const first = [say("read", pdf(), png)], [{ session }] = (await h.ask(first)).sent as any
  const [{ session: other }] = (await h.ask([user("hello")], { "x-session-affinity": "other" })).sent as any
  for (const id of [session, other]) fill(h.client, id, LIMIT, 100)
  h.processes[0]!.notify("session/update", { sessionId: session, update })
  await Bun.sleep(5)
  expect(h.client.getSessionMedia(session)).toEqual({ pdfChars: empties ? 0 : LIMIT, imageChars: empties ? 0 : 100, loaded: false })
  expect(h.client.getSessionMedia(other)!.pdfChars).toBe(LIMIT)
  const got = await h.ask([...first, answer, say("next", pdf("two"))])
  expect(got.sent[0]!.session === session).toBe(empties)
}))

test("a compaction without a session empties no count", () => conversation(async h => {
  const [{ session }] = (await h.ask([user("hello")])).sent as any
  fill(h.client, session, LIMIT)
  h.processes[0]!.notify("session/update", { update: summarized("summarization_completed", byHand) })
  await Bun.sleep(5)
  expect(h.client.getSessionMedia(session)!.pdfChars).toBe(LIMIT)
}))

test("a compaction while a prompt with PDFs runs keeps the turn working", () => conversation(async h => {
  h.next((message, process) => {
    process.notify("session/update", { sessionId: message.params.sessionId, update: summarized("summarization_completed", byKiro) })
    reply(message, process)
  })
  const first = [say("read", pdf())], got = await h.ask(first)
  expect(got.errors).toEqual([])
  expect(h.client.getSessionMedia(got.sent[0]!.session)).toEqual({ pdfChars: 0, imageChars: 0, loaded: false })
  h.next((message, process) => process.error(message.id, -32000, "Improperly formed request.", { errorType: "BedrockValidationError" }))
  // Nothing of a PDF is left in the session, so the error is an ordinary one.
  const next = await h.ask([...first, answer, user("more")])
  expect(next.sent).toHaveLength(1)
  expect(next.errors.map(error => error.message)).toEqual(["Improperly formed request."])
}))

for (const [name, parts, left] of [
  ["in the middle", ["one", byHand, "two"], ["two"]], ["at the end", ["one", "two", byKiro], []], ["twice", ["one", byHand, "two", byKiro, "three"], ["three"]],
  ["as a last resort", ["one", lastResort, "two"], ["one", "two"]],
] as Array<[string, any[], string[]]>) test(`a load counts only the files after a compaction: ${name}`, () => conversation(async h => {
  const first = [user("hello")], [{ session }] = (await h.ask(first)).sent as any
  await h.client.stop()
  h.handle((message, process) => {
    if (message.method === "session/load") for (const part of parts) process.notify("session/update", { sessionId: session, update: typeof part === "string"
      ? { sessionUpdate: "user_message_chunk", content: { type: "resource", resource: { uri: "x", mimeType: "application/pdf", blob: bytes(part).toString("base64") } } }
      : { sessionUpdate: "session_info_update", _meta: { kiro: { summarizationSeparator: true, kind: "summarization_separator", compaction: part, replay: true } } } })
  })
  await h.client.start()
  await h.client.loadSession(session)
  const pdfChars = left.reduce((sum, id) => sum + bytes(id).toString("base64").length, 0)
  expect(h.client.getSessionMedia(session)).toEqual({ pdfChars, imageChars: 0, loaded: true })
}))

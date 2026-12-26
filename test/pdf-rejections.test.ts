import { afterAll, beforeAll, expect, spyOn, test } from "bun:test"
import * as childProcess from "node:child_process"
import { createHash } from "node:crypto"
import { KiroACPError } from "../src/acp-errors"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { newPdfTurn, notePdfAnswer, pdfRefusal, rejectPdfs } from "../src/pdf-documents"
import { calls, heldCallsFixture, PNG, results, tools, user } from "./held-calls-fixture"
import { acceptDocuments, v3Harness, type FakeACPProcess } from "./v3-fixtures"

let refuseDocuments: () => void
beforeAll(() => { refuseDocuments = acceptDocuments() })
afterAll(() => refuseDocuments())

const marker = `marker-${crypto.randomUUID()}-${crypto.randomUUID()}`
const bytes = (id: string) => Buffer.from(`%PDF-1.7\n${marker}\n${id}\n%%EOF`)
const base64 = (id: string) => bytes(id).toString("base64")
const docName = (id: string) => `${id}-${createHash("sha256").update(bytes(id)).digest("hex").slice(0, 16)}`
const text = (value: string) => ({ type: "text", text: value })
const pdf = (id = "one"): any => ({ type: "file", mediaType: "application/pdf", filename: `${id}.pdf`, data: bytes(id) })
const png: any = { type: "file", mediaType: "image/png", data: PNG.data }
const say = (...parts: any[]): any => ({ role: "user", content: parts.map(part => typeof part === "string" ? text(part) : part) })
const answer: any = { role: "assistant", content: [text("ok")] }
const refused = (reason: string, name = "one.pdf") => `The PDF "${name}" was not delivered to you: ${reason}. Tell the user that you can't read it, and why.`
const warning = (reason: string, name = "one.pdf") => ({ type: "unsupported", feature: "PDF input", details: `The PDF "${name}" was not sent to the model: ${reason}.` })
const headers = { "x-session-affinity": "conversation", "x-opencode-session-id": "host" }
const noHelp = "; sending the same file again will not help"
const requestId = "(Request ID: 11111111-2222-3333-4444-555555555555)"

/** An error as Kiro 3 sends it. */
type Failure = [message: string, errorType: string, code?: number]
const document = (message: string): Failure => [message, "DocumentValidationError"]
const size = (id = "one") => document(`Document '${docName(id)}' exceeds maximum size of 4.5MB ${requestId}`)
const pages: Failure = [`image processing failed: processing failed: PDF pages exceed the remaining conversation image limit ${requestId}`, "ImageValidationError"]
const hundred = document("The document exceeds the maximum page limit of 100 pages.")
const password = document(`Password protected documents are not supported. ${requestId}`)
const malformed: Failure = [`Improperly formed request. ${requestId}`, "BedrockValidationError"]
const noModel = document(`The selected model does not support document input. ${requestId}`)
const overload: Failure = ["The model is overloaded", "ModelOverloadedError"]

const ids = (prompt: any[]) => prompt.filter(block => block.type === "resource").map(({ resource }) => resource.uri.slice("attachment:///".length, -".pdf".length))
const shown = (prompt: any[]) => prompt.map(block => block.text ?? "").join("\n")
const warnings = (parts: any[]) => parts.flatMap(part => part.type === "stream-start" ? part.warnings : [])
const errors = (parts: any[]) => parts.flatMap(part => part.type === "error" ? [part.error] : [])
const fail = (process: FakeACPProcess, id: number, [message, errorType, code = -32000]: Failure) =>
  process.error(id, code, message, { errorType, retryErrorType: "CLIENT_ERROR", requestId: "11111111" })

/** One client whose prompts fail in the given order; further ones are answered. */
async function conversation(run: (h: Awaited<ReturnType<typeof open>>) => Promise<void>, options: { modelId?: string } = {}) {
  const h = await open(options)
  try { await run(h) } finally { await h.dispose() }
}
async function open({ modelId = "model" }: { modelId?: string } = {}) {
  const h = v3Harness(), failures: Array<Failure | undefined | ((message: any, process: FakeACPProcess) => void)> = []
  const chosen = spyOn(KiroACPLanguageModel.prototype as any, "ensureModel").mockResolvedValue(undefined)
  const sent: Array<{ session: string; prompt: any[] }> = [], loads: any[][] = []
  h.handle((message, process) => {
    if (message.method === "session/load") for (const content of loads.shift() ?? [])
      process.notify("session/update", { sessionId: message.params.sessionId, update: { sessionUpdate: "user_message_chunk", content } })
    if (message.method !== "session/prompt") return
    sent.push({ session: message.params.sessionId, prompt: message.params.prompt })
    const failure = failures.shift()
    if (typeof failure === "function") { failure(message, process); return true }
    if (failure) { fail(process, message.id, failure); return true }
    process.notify("session/update", { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "ok" } } })
    process.reply(message.id, { stopReason: "end_turn" })
    return true
  })
  const model = (id = modelId) => new KiroACPLanguageModel(id, { client: h.client, stall: { afterMs: 0 } })
  const own = model()
  const ask = async (prompt: any[], { using = own, signal, extra = headers }: { using?: KiroACPLanguageModel; signal?: AbortSignal; extra?: any } = {}) => {
    const parts: any[] = [], count = sent.length
    const { stream, request } = await using.doStream({ prompt, headers: extra, tools, abortSignal: signal })
    for await (const part of stream) parts.push(part)
    expectNoContent([sent, parts, errors(parts).map(error => [error.message, error.data, error.stack]), request])
    return { parts, sent: sent.slice(count), errors: errors(parts), warnings: warnings(parts) }
  }
  return { ...h, failures, sent, loads, model, ask, async dispose() { chosen.mockRestore(); await h.dispose() } }
}

function expectNoContent(value: unknown): void {
  const seen = JSON.stringify(value, (key, item) => key === "blob" ? undefined : item)
  for (const secret of [marker, base64("one").slice(16, 60), "Request ID"]) expect(seen).not.toContain(secret)
}

const rejections: Array<[string, Failure, string, boolean]> = [
  ["size", size(), "Kiro says that it is too large", true],
  ["password", password, "it is protected with a password", true],
  ["100 pages", hundred, "it has too many pages", true],
  ["shared pages", pages, "it has too many pages", true],
  ["count", document("Too many documents attached (6). Maximum is 5 per message."), "too many PDFs were sent together", true],
  ["not a PDF", document(`"${docName("one")}.pdf" does not appear to be a valid pdf file.`), "Kiro says that it is damaged or not a PDF", true],
  ["malformed", malformed, "Kiro could not read it; the file may be damaged", true],
  ["another reason", document(`Something about ${marker} ${base64("one")}`), "Kiro rejected it", true],
]
for (const [name, failure, reason] of rejections) test(`a rejected PDF gets an answer and stays out: ${name}`, () => conversation(async h => {
  h.failures.push(failure)
  const first = [say("read", pdf())], got = await h.ask(first)
  expect(got.errors).toEqual([])
  expect(got.sent.map(({ prompt }) => ids(prompt))).toEqual([[docName("one")], []])
  expect(got.sent[1]!.session).not.toBe(got.sent[0]!.session)
  expect(shown(got.sent[1]!.prompt)).toContain(refused(reason + noHelp))
  expect(got.warnings).toEqual([warning(reason + noHelp)])
  const next = await h.ask([...first, answer, user("more")])
  expect(next.sent).toEqual([{ session: got.sent[1]!.session, prompt: [text("more")] }])
  // It was the only file of a clean session, so it is not tried again.
  const again = await h.ask([...first, answer, user("more"), answer, say("again", pdf())])
  expect(again.sent.map(({ prompt }) => ids(prompt))).toEqual([[]])
  expect(again.warnings).toEqual([warning(reason + noHelp)])
}))

test("a model without PDF input is asked once and another one still gets the file", () => conversation(async h => {
  const reason = "the model kimi cannot read PDFs"
  h.failures.push(noModel)
  const first = [say("read", pdf())], got = await h.ask(first)
  expect(got.sent).toHaveLength(2)
  expect(got.warnings).toEqual([warning(reason)])
  const other = await h.ask([...first, answer, say("another", pdf("two"))])
  expect(other.sent).toHaveLength(1)
  expect(other.warnings).toEqual([warning(reason, "two.pdf")])
  const switched = await h.ask([...first, answer, say("another", pdf("two")), answer, say("again", pdf())], { using: h.model("claude-haiku-5.5") })
  expect(switched.sent.map(({ prompt }) => ids(prompt))).toEqual([[docName("one")]])
}, { modelId: "kimi" }))

test("a model without PDF input gets none of the files that were left over either", () => conversation(async h => {
  h.failures.push(noModel)
  const names = ["one", "two", "three", "four", "five", "six"], got = await h.ask([say("read", ...names.map(pdf))])
  expect(got.errors).toEqual([])
  expect(got.sent.map(({ prompt }) => ids(prompt).length)).toEqual([5, 0])
  expect(got.warnings).toEqual(names.map(name => warning("the model kimi cannot read PDFs", `${name}.pdf`)))
}, { modelId: "kimi" }))

const fileType = (id: string) => document(`Unsupported file type: '${docName(id)}'. Supported: PDF, DOCX, TXT ${requestId}`)
test("a file type that a model refuses keeps only the named file from it", () => conversation(async h => {
  const reason = "the model kimi cannot read PDFs"
  h.failures.push(fileType("one"))
  const first = [say("compare", pdf(), pdf("two"))], got = await h.ask(first)
  expect(got.errors).toEqual([])
  expect(got.sent.map(({ prompt }) => ids(prompt))).toEqual([[docName("one"), docName("two")], []])
  expect(got.warnings).toEqual([warning(reason), warning(reason, "two.pdf")])
  const next = await h.ask([...first, answer, say("again", pdf(), pdf("two"))])
  expect(next.sent.map(({ prompt }) => ids(prompt))).toEqual([[docName("two")]])
  expect(next.warnings).toEqual([warning(reason)])
  const switched = await h.ask([...first, answer, say("again", pdf())], { using: h.model("claude-haiku-5.5"), extra: {} })
  expect(switched.sent.map(({ prompt }) => ids(prompt))).toEqual([[docName("one")]])
}, { modelId: "kimi" }))

test("a file type refused for an older file costs one replay without PDFs and marks nothing", () => conversation(async h => {
  const first = [say("read", pdf("old"))]
  await h.ask(first, { using: h.model("claude-haiku-5.5") })
  h.failures.push(fileType("old"))
  const second = [...first, answer, say("new", pdf())], got = await h.ask(second)
  expect(got.errors).toEqual([])
  expect(got.sent.map(({ prompt }) => ids(prompt))).toEqual([[docName("one")], []])
  expect(shown(got.sent[1]!.prompt)).toContain(`The earlier PDF "${docName("old")}" in this conversation can no longer be read (the model kimi cannot read PDFs).`)
  expect((await h.ask([...second, answer, say("again", pdf())])).sent.map(({ prompt }) => ids(prompt))).toEqual([[docName("one")]])
}, { modelId: "kimi" }))

test("a name that Kiro changed cannot point to an older file when there was none", () => conversation(async h => {
  h.failures.push(document(`Document 'other-1234567890abcdef' exceeds maximum size of 4.5MB ${requestId}`))
  const got = await h.ask([say("read", pdf())])
  expect(got.errors).toEqual([])
  expect(got.sent.map(({ prompt }) => ids(prompt))).toEqual([[docName("one")], []])
  expect(got.warnings).toEqual([warning(`Kiro says that it is too large${noHelp}`)])
}))

test("a switch to a model without PDF input answers after one replay without the older PDF", () => conversation(async h => {
  const first = [say("read", pdf())]
  await h.ask(first)
  h.failures.push(noModel)
  const got = await h.ask([...first, answer, user("more")], { using: h.model("kimi") })
  expect(got.errors).toEqual([])
  expect(got.sent.map(({ prompt }) => ids(prompt))).toEqual([[], []])
  expect(shown(got.sent[1]!.prompt)).toContain("An earlier PDF in this conversation can no longer be read (the model kimi cannot read PDFs). Attach or open it again if it is needed.")
  expect(got.warnings).toEqual([{ type: "unsupported", feature: "PDF input",
    details: "An earlier PDF in this conversation can no longer be read: the model kimi cannot read PDFs." }])
}))

test("only the named file stays out when several were sent", () => conversation(async h => {
  h.failures.push(size("two"))
  const got = await h.ask([say("compare", pdf(), pdf("two"))])
  expect(got.sent.map(({ prompt }) => ids(prompt))).toEqual([[docName("one"), docName("two")], [docName("one")]])
  expect(got.warnings).toEqual([warning(`Kiro says that it is too large${noHelp}`, "two.pdf")])
}))

test("files that no error names stay out for this turn only", () => conversation(async h => {
  h.failures.push(password)
  const first = [say("compare", pdf(), pdf("two"))], got = await h.ask(first)
  expect(got.sent.map(({ prompt }) => ids(prompt).length)).toEqual([2, 0])
  const second = [...first, answer, say("again", pdf())]
  expect((await h.ask(second)).sent.map(({ prompt }) => ids(prompt))).toEqual([[docName("one")]])
  // The same file in an older message is not reported a second time.
  h.failures.push(password)
  const third = await h.ask([...second, answer, say("once more", pdf())])
  expect(third.sent.map(({ prompt }) => ids(prompt))).toEqual([[docName("one")], []])
  expect(third.warnings).toEqual([warning("it is protected with a password")])
}))

for (const beside of ["an older PDF", "an older image", "an image in the same message"])
  test(`a good file is not blamed for good when there was ${beside}`, () => conversation(async h => {
    const first = [beside === "an older PDF" ? say("read", pdf("old")) : beside === "an older image" ? say("look", png) : user("hello")]
    await h.ask(first)
    h.failures.push(malformed)
    const second = [...first, answer, say("new", pdf(), ...beside.startsWith("an image") ? [png] : [])]
    expect((await h.ask(second)).sent.map(({ prompt }) => ids(prompt))).toEqual([[docName("one")], []])
    expect((await h.ask([...second, answer, say("again", pdf())])).sent.map(({ prompt }) => ids(prompt))).toEqual([[docName("one")]])
  }))

for (const failure of [pages, hundred]) {
  test(`a page limit reached with earlier files gets one retry with the new file: ${failure[1]}`, () => conversation(async h => {
    const first = [say("read", pdf("old"))]
    await h.ask(first)
    h.failures.push(failure)
    const got = await h.ask([...first, answer, say("new", pdf())])
    expect(got.errors).toEqual([])
    expect(got.sent.map(({ prompt }) => ids(prompt))).toEqual([[docName("one")], [docName("one")]])
    expect(new Set(got.sent.map(({ session }) => session)).size).toBe(2)
    expect(got.warnings).toEqual([])
  }))

  test(`a page limit that the retry meets too leaves the new file out: ${failure[1]}`, () => conversation(async h => {
    const first = [say("read", pdf("old"))]
    await h.ask(first)
    h.failures.push(failure, failure)
    const got = await h.ask([...first, answer, say("new", pdf())])
    expect(got.errors).toEqual([])
    expect(got.sent.map(({ prompt }) => ids(prompt))).toEqual([[docName("one")], [docName("one")], []])
    expect(got.warnings).toEqual([warning(`it has too many pages${noHelp}`)])
  }))
}

test("a file sent while a tool ran is part of the retry", async () => {
  const h = await heldCallsFixture("v3", ["call"])
  try {
    const history = [say("read", pdf("old")), calls("call"), results({ call: { type: "text", value: "done" } }), say("also", pdf())]
    await h.send(history.slice(0, 1))
    const resumed = h.send(history); await h.responses.get("call"); h.settle(); await resumed
    let count = 0
    h.next((message, process) => count++ ? process.reply(message.id, { stopReason: "end_turn" }) : fail(process, message.id, pages))
    await h.send([...history, answer, user("next")])
    expect(h.prompts.slice(1).map(({ prompt }) => ids(prompt))).toEqual([[docName("one")], [docName("one")]])
    expect(shown(h.prompts[2].prompt).split("is attached as document")).toHaveLength(2)
  } finally { await h.dispose() }
})

const exhausted = "Session recovery limit exceeded: "
for (const [name, failure, message] of [
  ["a rejection", malformed, "Kiro rejected the request again without its PDFs"],
  ["overload", overload, "Kiro could not answer without the PDFs either. Send the message again."],
  ["a lost session", ["Session not found", "SessionNotFoundError"], "Kiro could not answer without the PDFs either. Send the message again."],
  ["an internal error", [`failed on ${marker}`, "InternalError", -32603], "Kiro could not answer without the PDFs either. Send the message again."],
] as Array<[string, Failure, string]>) test(`the replay without PDFs is the last one: ${name}`, () => conversation(async h => {
  const spawned = spyOn(childProcess, "execFileSync").mockImplementation(((_: string, args: string[]) =>
    args.includes("--version") ? "kiro-cli 3.13.0" : '{"accountType":"IamIdentityCenter","email":"user@example.com"}') as any)
  try {
    h.failures.push(size(), failure)
    const first = [say("read", pdf())], got = await h.ask(first)
    expect(got.sent).toHaveLength(2)
    expect(got.errors).toHaveLength(1)
    expect(got.errors[0].message).toBe(exhausted + message)
    expect(got.errors[0].code).toBe(failure[2] ?? -32000)
    expect(got.errors[0].data).toEqual({ errorType: failure[1], reason: "session-recovery-exhausted" })
    const next = await h.ask([...first, user("go on")])
    expect(next.errors).toEqual([])
    expect(next.sent.map(({ prompt }) => ids(prompt))).toEqual([[docName("one")]])
    expect(new Set([...got.sent, ...next.sent].map(({ session }) => session)).size).toBe(3)
  } finally { spawned.mockRestore() }
}))

test("errors that the SDK makes keep their form in the last replay", () => conversation(async h => {
  h.failures.push(size(), ["Not logged in. Run 'kiro-cli login'", "AuthError"])
  expect((await h.ask([say("read", pdf())])).errors[0].data.reason).toBe("not-logged-in")
  const abort = new AbortController()
  h.failures.push(size("two"), () => abort.abort())
  const cancelled = await h.ask([say("other", pdf("two"))], { signal: abort.signal, extra: {} })
  expect(cancelled.sent).toHaveLength(2)
  expect(cancelled.errors.map(error => error.message)).toEqual(["Request was cancelled by user"])
  h.failures.push(size("three"), (_, process) => { process.exit(1) }, (_, process) => { process.exit(1) })
  const lost = await h.ask([say("third", pdf("three"))], { extra: {} })
  expect(lost.errors[0].name).toBe("KiroACPConnectionError")
}))

for (const [name, failure] of [["overload", overload], ["a login error", ["Not logged in. Run 'kiro-cli login'", "AuthError"]], ["another image error", ["Image is too small", "ImageValidationError"]],
  ["another malformed request", [`Improperly formed request: ${"x".repeat(3)}`, "BedrockValidationError"]], ["another code", [password[0], password[1], -32001]]] as Array<[string, Failure]>)
  test(`a PDF turn shows other errors as before: ${name}`, () => conversation(async h => {
    h.failures.push(failure)
    const parts: any[] = []
    for await (const part of (await h.model().doStream({ prompt: [say("read", pdf())], headers, tools })).stream) parts.push(part)
    expect(h.sent).toHaveLength(1)
    expect(errors(parts)[0].message).toContain(failure[0])
    expect(errors(parts)[0].data.errorType).toBe(failure[1])
  }))

for (const failure of [malformed, pages, password, noModel]) test(`a conversation without a PDF shows the error as before: ${failure[0].slice(0, 20)}`, () => conversation(async h => {
  const first = [say("look", png)]
  await h.ask(first)
  h.failures.push(failure)
  const parts: any[] = []
  for await (const part of (await h.model().doStream({ prompt: [...first, answer, say("more", png)], headers, tools })).stream) parts.push(part)
  expect(h.sent).toHaveLength(2)
  expect(errors(parts).map(error => error.message)).toEqual([failure[0]])
  expect((await h.ask([...first, answer, say("more", png), user("next")])).sent[0]!.session).toBe(h.sent[0]!.session)
}))

test("an unrelated malformed image after a PDF turn costs one replay and then fails visibly", () => conversation(async h => {
  const first = [say("read", pdf())]
  await h.ask(first)
  h.failures.push(malformed, malformed)
  const second = [...first, answer, say("look", png)], got = await h.ask(second)
  expect(got.sent).toHaveLength(2)
  expect(shown(got.sent[1]!.prompt)).toContain("Kiro refused the conversation with its earlier PDFs.")
  expect(got.errors[0].message).toBe(`${exhausted}Kiro rejected the request again without its PDFs`)
  // Nothing is held against the older file.
  expect((await h.ask([...second, answer, say("again", pdf())])).sent.map(({ prompt }) => ids(prompt))).toEqual([[docName("one")]])
}))

for (const [name, failure, note] of [
  ["named", size("old"), `The earlier PDF "${docName("old")}" in this conversation can no longer be read (Kiro says that it is too large). Attach or open it again if it is needed.`],
  ["unnamed", password, "An earlier PDF in this conversation can no longer be read (it is protected with a password). Attach or open it again if it is needed."],
  ["named like content", document(`Document '${marker}' exceeds maximum size of 4.5MB`), "An earlier PDF in this conversation can no longer be read (Kiro says that it is too large). Attach or open it again if it is needed."],
] as Array<[string, Failure, string]>) for (const files of [0, 1]) test(`a broken session that was loaded answers plain text, file ${name}, new files=${files}`, () => conversation(async h => {
  const first = [say("read", pdf("old"))]
  await h.ask(first)
  await h.client.stop()
  h.loads.push([{ type: "text", text: "read" }, { type: "resource", resource: { uri: "attachment:///old.pdf", mimeType: "application/pdf", blob: base64("old") } }])
  h.failures.push(failure)
  const got = await h.ask([...first, answer, say("more", ...files ? [pdf()] : [])])
  expect(got.errors).toEqual([])
  expect(got.sent).toHaveLength(2)
  expect(got.sent[1]!.session).not.toBe(got.sent[0]!.session)
  const current = files > 0 && name !== "named"
  expect(shown(got.sent[1]!.prompt).includes(note)).toBe(!current)
  expect(ids(got.sent[1]!.prompt)).toEqual(files && !current ? [docName("one")] : [])
  expect(got.warnings).toHaveLength(1)
  // What the loaded session held is not certain, so an unnamed new file is tried again.
  if (files) expect((await h.ask([...first, answer, say("more", pdf()), answer, say("again", pdf())])).sent.map(({ prompt }) => ids(prompt))).toEqual([[docName("one")]])
}))

test("the reason for an older PDF is not lost when Kiro then rejects a new one", () => conversation(async h => {
  const first = [say("read", pdf("old"))]
  await h.ask(first)
  h.failures.push(size("old"), size("new"))
  const got = await h.ask([...first, answer, say("and this", pdf("new"))])
  expect(got.errors).toEqual([])
  expect(got.sent.map(({ prompt }) => ids(prompt))).toEqual([[docName("new")], [docName("new")], []])
  expect(shown(got.sent[2]!.prompt)).toContain(`The earlier PDF "${docName("old")}" in this conversation can no longer be read`)
  expect(got.warnings.map(({ details }: any) => details)).toEqual([expect.stringContaining('"new.pdf"'), expect.stringContaining(docName("old"))])
  expect(shown((await h.ask([...first, answer, say("and this", pdf("new")), answer, user("more")])).sent[0]!.prompt)).toBe("more")
}))

test("a model that cannot read PDFs does not speak for another one in the same turn", () => {
  const turn = Object.assign(newPdfTurn(), { modelId: "kimi", sent: new Map([["hash", "one"]]) })
  expect(rejectPdfs(turn, new KiroACPError(noModel[0], -32000, { errorType: noModel[1] }), undefined)).toBe(true)
  for (const hash of ["", "hash"]) {
    expect(pdfRefusal({}, "kimi", turn)(hash)).toBe("the model kimi cannot read PDFs")
    expect(pdfRefusal({}, "claude-haiku-5.5", turn)(hash)).toBeUndefined()
  }
})

test("a damaged file stays out for every model of the turn", () => {
  const turn = Object.assign(newPdfTurn(), { modelId: "model", sent: new Map([["hash", "one"]]) })
  expect(rejectPdfs(turn, new KiroACPError(malformed[0], -32000, { errorType: malformed[1] }), undefined)).toBe(true)
  for (const model of ["model", "claude-haiku-5.5"]) expect(pdfRefusal({}, model, turn)("hash")).toContain("the file may be damaged")
})

test("the reason for an older PDF ends with Kiro's output", () => {
  const turn = Object.assign(newPdfTurn(), { modelId: "model", earlier: true })
  expect(rejectPdfs(turn, new KiroACPError(size("old")[0], -32000, { errorType: size("old")[1] }), { pdfChars: 1, imageChars: 0, loaded: false })).toBe(true)
  expect(turn.note?.text).toContain(docName("old"))
  notePdfAnswer({}, turn)
  expect(turn.note).toBeUndefined()
})

test("a rejection after output is shown in own words and the next message works", () => conversation(async h => {
  h.failures.push((message, process) => {
    process.notify("session/update", { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "partial" } } })
    fail(process, message.id, document(`Document '${docName("one")}' exceeds maximum size of 4.5MB: ${marker} ${base64("one")}`))
  })
  const first = [say("read", pdf())], got = await h.ask(first)
  expect(got.sent).toHaveLength(1)
  expect(got.errors[0].message).toBe("Kiro refused a PDF of this conversation. Send the message again. If it fails again, remove the message with the PDF or start a new session.")
  expect(got.errors[0].data).toEqual({ errorType: "DocumentValidationError" })
  const next = await h.ask([...first, answer, user("next")])
  expect(next.errors).toEqual([])
  expect(next.sent.map(({ session }) => session)).not.toContain(got.sent[0]!.session)
}))

test("a rejection during an interruption is not recovered and leaves no broken session", () => conversation(async h => {
  const abort = new AbortController()
  h.failures.push((message, process) => { abort.abort(); setTimeout(() => fail(process, message.id, size()), 5) })
  const first = [say("read", pdf())], got = await h.ask(first, { signal: abort.signal })
  expect(got.sent).toHaveLength(1)
  expect(got.errors).toHaveLength(1)
  const next = await h.ask([...first, user("next")])
  expect(next.errors).toEqual([])
  expect(next.sent.map(({ session }) => session)).not.toContain(got.sent[0]!.session)
}))

for (const when of ["while the host runs the tool", "after the result"]) test(`a rejection after a tool call answers without the file, ${when}`, async () => {
  const h = await heldCallsFixture("v3", ["call"])
  try {
    const first = [say("read", pdf())], history = [...first, calls("call"), results({ call: { type: "text", value: "RESULT" } })]
    await h.send(first)
    const [{ id }] = h.processes[0]!.messages.filter(message => message.method === "session/prompt")
    let resumed
    if (when.startsWith("while")) { fail(h.processes[0]!, id, size()); await Bun.sleep(5); resumed = h.send(history) }
    else { resumed = h.send(history); await h.responses.get("call"); fail(h.processes[0]!, id, size()) }
    const { parts } = await resumed
    expect(errors(parts)).toEqual([])
    expect(h.prompts.map(({ prompt }) => ids(prompt))).toEqual([[docName("one")], []])
    expect(shown(h.prompts[1].prompt)).toContain("RESULT")
    expect(shown(h.prompts[1].prompt)).toContain(refused(`Kiro says that it is too large${noHelp}`))
    expectNoContent([h.prompts, parts])
  } finally { await h.dispose() }
})

for (const named of [true, false]) test(`a rejected PDF of a tool is explained in its result, named=${named}`, async () => {
  const h = await heldCallsFixture("v3", ["call"])
  try {
    await h.send([say("compare", pdf())])
    let count = 0
    h.next((message, process) => count++ ? process.reply(message.id, { stopReason: "end_turn" }) : fail(process, message.id, named ? size("tool") : password))
    const { parts } = await h.send([say("compare", pdf()), calls("call"), results({ call: { type: "content", value: [
      text("done"), { type: "file-data", mediaType: "application/pdf", filename: "tool.pdf", data: base64("tool") }] } })])
    expect(errors(parts)).toEqual([])
    expect(h.prompts.map(({ prompt }) => ids(prompt))).toEqual([[docName("one")], [docName("tool")], [docName("one")]])
    const reason = named ? `Kiro says that it is too large${noHelp}` : "it is protected with a password"
    expect(shown(h.prompts[2].prompt)).toContain(`Tool output:\ndone\n${refused(reason, "tool.pdf")}`)
    expect(warnings(parts)).toEqual([warning(reason, "tool.pdf")])
    expectNoContent([h.prompts, parts])
  } finally { await h.dispose() }
})

type Turn = Awaited<ReturnType<typeof heldCallsFixture>>
/** Answer the prompts of a turn after the first one by the given steps. */
function follow(h: Turn, ...steps: Array<Failure | { call: string; then?: Failure } | "answer">): void {
  h.next((message, process) => {
    const step = steps.shift()!
    if (step === "answer") {
      process.notify("session/update", { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "ok" } } })
      process.reply(message.id, { stopReason: "end_turn" })
    } else if (Array.isArray(step)) fail(process, message.id, step)
    else {
      h.announce([step.call], process)
      void h.hold(step.call).then(() => { if (step.then) fail(process, message.id, step.then) })
    }
  })
}
const toolFile = (id: string) => ({ type: "content", value: [{ type: "file-data", mediaType: "application/pdf", filename: `${id}.pdf`, data: base64(id) }] })

for (const [name, failure] of [["named", size], ["unnamed", () => malformed]] as const) test(`two broken files opened one after the other are both explained and the turn goes on, ${name}`, async () => {
  const h = await heldCallsFixture("v3", ["first"])
  try {
    follow(h, failure("one"), { call: "second" }, failure("two"), { call: "third" }, failure("three"), "answer")
    const history: any[] = [user("read all")], got: any[] = []
    await h.send(history)
    for (const [id, file] of [["first", "one"], ["second", "two"], ["third", "three"]] as const) {
      history.push(calls(id), results({ [id]: toolFile(file) }))
      const { parts } = await h.send(history)
      expect(errors(parts)).toEqual([])
      got.push(parts)
    }
    expect(h.prompts.map(({ prompt }) => ids(prompt))).toEqual([[], [docName("one")], [], [docName("two")], [], [docName("three")], []])
    const reason = (name === "named" ? "Kiro says that it is too large" : "Kiro could not read it; the file may be damaged") + noHelp
    expect(got.map(warnings)).toEqual(["one", "two", "three"].map(id => [warning(reason, `${id}.pdf`)]))
    for (const [index, id] of [[2, "one"], [4, "two"], [6, "three"]] as const) expect(shown(h.prompts[index].prompt)).toContain(refused(reason, `${id}.pdf`))
    expect(got.at(-1).some((part: any) => part.type === "text-delta" && part.delta === "ok")).toBe(true)
    expectNoContent([h.prompts, got])
  } finally { await h.dispose() }
})

test("a file refused in a turn is not sent again in it, also when a tool returns it again", async () => {
  const h = await heldCallsFixture("v3", ["first"])
  try {
    follow(h, password, { call: "second" }, { call: "third" })
    const history: any[] = [say("read", pdf()), calls("first"), results({ first: toolFile("two") })]
    await h.send(history.slice(0, 1)); await h.send(history)
    history.push(calls("second"), results({ second: toolFile("two") }))
    const resumed = h.send(history), response = await h.responses.get("second")
    h.settle(); await resumed
    expect(response.result).toStartWith(refused("it is protected with a password", "two.pdf"))
    expect(h.prompts.map(({ prompt }) => ids(prompt))).toEqual([[docName("one")], [docName("two")], [docName("one")]])
  } finally { await h.dispose() }
})

for (const later of [overload, malformed]) test(`an error after a healthy replay is an ordinary one: ${later[1]}`, async () => {
  const h = await heldCallsFixture("v3", ["first"])
  try {
    follow(h, size(), { call: "second", then: later })
    const history: any[] = [user("read"), calls("first"), results({ first: toolFile("one") })]
    await h.send(history.slice(0, 1)); await h.send(history)
    const { parts } = await h.send([...history, calls("second"), results({ second: { type: "text", value: "B" } })])
    expect(h.prompts).toHaveLength(3)
    expect(errors(parts).map(error => [error.message, error.data.errorType])).toEqual([[later[0], later[1]]])
  } finally { await h.dispose() }
})

test("an unclear refusal is replayed once, and the same error later in the turn is an ordinary one", async () => {
  const h = await heldCallsFixture("v3", ["unused"])
  try {
    const first = [say("read", pdf("old"))]
    const opened = h.send(first); await opened; h.settle(); await Bun.sleep(5)
    const history: any[] = [...first, answer, user("go on")]
    follow(h, malformed, { call: "second", then: malformed })
    await h.send(history)
    const { parts } = await h.send([...history, calls("second"), results({ second: { type: "text", value: "B" } })])
    expect(h.prompts.map(({ prompt }) => ids(prompt))).toEqual([[docName("old")], [], []])
    expect(errors(parts).map(error => error.message)).toEqual([malformed[0]])
  } finally { await h.dispose() }
})

test("the client counts what each session was sent and what a load brings back", () => conversation(async h => {
  const size = (id: string) => base64(id).length, media = (session: string) => h.client.getSessionMedia(session)
  const first = [say("read", pdf(), png)], [{ session }] = (await h.ask(first)).sent as any
  expect(media(session)).toEqual({ pdfChars: size("one"), imageChars: PNG.data.length, loaded: false })
  const second = [...first, answer, say("again", pdf())]
  await h.ask(second)
  expect(media(session)!.pdfChars).toBe(2 * size("one"))
  const abort = new AbortController()
  h.failures.push((message, process) => { abort.abort(); process.reply(message.id, { stopReason: "cancelled" }) })
  await h.ask([...second, answer, say("cancelled", pdf())], { signal: abort.signal })
  expect(media(session)!.pdfChars).toBe(3 * size("one"))
  await h.client.stop()
  h.loads.push([{ type: "resource", resource: { uri: "x", mimeType: "application/pdf", blob: base64("one") } }, { type: "image", data: PNG.data, mimeType: "image/png" }, text("hi")])
  h.failures.push(overload)
  await h.ask([...second, answer, user("next")])
  expect(media(session)).toEqual({ pdfChars: size("one"), imageChars: PNG.data.length, loaded: true })
  expect(JSON.stringify([...Reflect.get(h.client, "sessionMedia")])).not.toContain(base64("one").slice(0, 20))
  h.failures.push(password)
  const got = await h.ask([...second, answer, user("next"), answer, user("last")])
  expect(media(session)).toBeUndefined()
  expect(media(got.sent.at(-1)!.session)).toEqual({ pdfChars: 0, imageChars: 0, loaded: false })
}))

test("two conversations on one client keep their rejections apart", () => conversation(async h => {
  h.failures.push(size(), undefined)
  const [one, two] = await Promise.all([h.ask([say("read", pdf())], { extra: { "x-session-affinity": "a" } }), h.ask([say("read", pdf("two"))], { extra: { "x-session-affinity": "b" } })])
  expect([...one.errors, ...two.errors]).toEqual([])
  expect(h.sent).toHaveLength(3)
  expect(two.warnings.length + one.warnings.length).toBe(1)
}))

test("an interruption during the recovery sends nothing more", () => conversation(async h => {
  const abort = new AbortController(), create = h.client.createSessionWithToolsPath.bind(h.client)
  await h.ask([user("hello")])
  h.failures.push(size())
  h.client.createSessionWithToolsPath = async path => { abort.abort(); return create(path) }
  const got = await h.ask([user("hello"), answer, say("read", pdf())], { signal: abort.signal })
  expect(got.sent).toHaveLength(1)
  expect(got.errors.map(error => error.message)).toEqual(["Request was cancelled by user"])
  h.client.createSessionWithToolsPath = create
  const next = await h.ask([user("hello"), answer, say("read", pdf()), user("next")])
  expect(next.errors).toEqual([])
}))

test("a generate call returns the answer and the warning of the recovery", () => conversation(async h => {
  h.failures.push(size())
  const result = await h.model().doGenerate({ prompt: [say("read", pdf())] })
  expect(result.content).toEqual([text("ok")] as any)
  expect(result.warnings).toEqual([warning(`Kiro says that it is too large${noHelp}`)] as any)
  h.failures.push(size("two"), malformed)
  await expect(h.model().doGenerate({ prompt: [say("read", pdf("two"))] })).rejects.toThrow(`${exhausted}Kiro rejected the request again without its PDFs`)
}))

test("injected context in a broken session fails in own words, and the next try works", () => conversation(async h => {
  const model = h.model()
  for await (const _ of (await model.doStream({ prompt: [say("read", pdf())], headers, tools })).stream) {}
  h.failures.push(size())
  const error = await model.injectContext("summary").catch(error => error)
  expect(error.message).toBe("Kiro refused a PDF of this conversation. Send the message again. If it fails again, remove the message with the PDF or start a new session.")
  await model.injectContext("summary")
  expect(new Set(h.sent.map(({ session }) => session)).size).toBe(2)
  h.failures.push(overload)
  await expect(model.injectContext("summary")).rejects.toThrow(overload[0])
}))

test("a request that arrives during a recovery waits for it and is answered", () => conversation(async h => {
  let second: Promise<any> | undefined
  h.failures.push((message, process) => {
    fail(process, message.id, size())
    second = h.ask([say("read", pdf()), user("quick question")])
  })
  const got = await h.ask([say("read", pdf())]), other = await second
  expect([...got.errors, ...other.errors]).toEqual([])
  expect(got.warnings).toHaveLength(1)
  expect(h.sent.slice(1).map(({ session }) => session)).not.toContain(h.sent[0]!.session)
}))

const media = (...files: any[]): any => say("Attached media from tool result:", ...files)
for (const loss of ["crash", "mode", "a rejected file"]) test(`a file sent while a tool ran is sent again after ${loss}`, async () => {
  const h = await heldCallsFixture("v3", ["call"])
  try {
    const history = [user("task"), calls("call"), results({ call: { type: "text", value: "done" } }), say("also", pdf())]
    await h.send(history.slice(0, 1))
    const resumed = h.send(history); await h.responses.get("call"); h.settle(); await resumed
    let count = 0
    h.next((message, process) => {
      if (count++) return process.reply(message.id, { stopReason: "end_turn" })
      if (loss === "crash") return process.exit(1)
      if (loss === "a rejected file") return fail(process, message.id, size("two"))
      process.notify("session/update", { sessionId: message.params.sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
    })
    const { parts } = await h.send([...history, answer, say("next", ...loss === "a rejected file" ? [pdf("two")] : [])])
    expect(errors(parts)).toEqual([])
    expect(h.prompts).toHaveLength(3)
    expect(ids(h.prompts[2].prompt)).toEqual([docName("one")])
    expect(shown(h.prompts[2].prompt)).toContain(`User: also\nPDF "one.pdf" is attached as document "${docName("one")}".`)
    expect(shown(h.prompts[2].prompt).split("one.pdf")).toHaveLength(2)
  } finally { await h.dispose() }
})

test("a file sent while a tool ran is found again after the host dropped older messages", async () => {
  const h = await heldCallsFixture("v3", ["call"])
  try {
    const old = [say("ancient", pdf("ancient")), answer, say("older", pdf("older")), answer]
    const round = [user("task"), calls("call"), results({ call: { type: "text", value: "done" } }), say("also", pdf("carried"))]
    await h.send([...old, round[0]])
    const resumed = h.send([...old, ...round]); await h.responses.get("call"); h.settle(); await resumed
    follow(h, { call: "second" }, password, "answer")
    const live = [...round, answer, user("next")]
    await h.send([...old, ...live])
    // A host builds its messages anew for each request.
    await h.send([...structuredClone(live), calls("second"), results({ second: toolFile("tool") })])
    expect(h.prompts.map(({ prompt }) => ids(prompt))).toEqual([[], [docName("carried")], [docName("tool")], [docName("carried")]])
  } finally { await h.dispose() }
})

for (const [name, failure] of [["named", size("bad")], ["unnamed", malformed]] as const) for (const steered of [false, true])
  test(`a broken file of a tool does not cost the user's own, ${name}, new user text=${steered}`, async () => {
    const h = await heldCallsFixture("v3", ["call"])
    try {
      const question = say("read", pdf("good"))
      follow(h, failure, "answer")
      await h.send([question])
      const { parts } = await h.send([question, calls("call"), results({ call: { type: "text", value: "PDF read successfully" } }), media(pdf("bad")),
        ...steered ? [user("be brief")] : []])
      expect(errors(parts)).toEqual([])
      expect(h.prompts.map(({ prompt }) => ids(prompt))).toEqual([[docName("good")], [docName("bad")], [docName("good")]])
      const replay = shown(h.prompts[2].prompt)
      expect(replay).toContain(`User: read\nPDF "good.pdf" is attached as document "${docName("good")}".`)
      expect(replay.split("good.pdf")).toHaveLength(2)
      expect(replay.split("bad.pdf")).toHaveLength(2)
      expect(replay).toContain('The PDF "bad.pdf" was not delivered to you: ')
      expect(warnings(parts)).toHaveLength(1)
    } finally { await h.dispose() }
  })

for (const first of [size(), malformed]) for (const [name, second] of [["the same error", malformed], ["overload", overload], ["an interruption", undefined]] as const)
  test(`a file is not blamed for later turns before the replay without it has worked: ${first[1]}, ${name}`, () => conversation(async h => {
    const abort = new AbortController(), question = [say("read", pdf())]
    h.failures.push(first, second ?? ((message, process) => { abort.abort(); process.reply(message.id, { stopReason: "cancelled" }) }))
    expect((await h.ask(question, { signal: abort.signal })).errors).toHaveLength(1)
    h.failures.push(first)
    const again = await h.ask(question)
    expect(again.errors).toEqual([])
    expect(again.sent.map(({ prompt }) => ids(prompt))).toEqual([[docName("one")], []])
    // Now it has.
    expect((await h.ask([...question, answer, say("again", pdf())])).sent.map(({ prompt }) => ids(prompt))).toEqual([[]])
  }))

const damaged = (id: string) => document(`"${docName(id)}.pdf" does not appear to be a valid pdf file.`)
for (const modelId of ["model", "auto"]) test(`two files that Kiro rejects by name one after the other are both left out: ${modelId}`, () => conversation(async h => {
  h.failures.push(damaged("one"), damaged("two"))
  const first = [say("compare", pdf(), pdf("two"))], got = await h.ask(first), reason = `Kiro says that it is damaged or not a PDF${modelId === "auto" ? "" : noHelp}`
  expect(got.errors).toEqual([])
  expect(got.sent.map(({ prompt }) => ids(prompt))).toEqual([[docName("one"), docName("two")], [docName("two")], []])
  expect(new Set(got.sent.map(({ session }) => session)).size).toBe(3)
  expect(got.warnings).toEqual([warning(reason), warning(reason, "two.pdf")])
  const next = await h.ask([...first, answer, user("more")])
  expect(next.errors).toEqual([])
  expect(next.sent).toEqual([{ session: got.sent[2]!.session, prompt: [text("more")] }])
}, { modelId }))

test("a rejection without a name in a replay that still had files leaves those out too", () => conversation(async h => {
  h.failures.push(damaged("one"), password)
  const got = await h.ask([say("compare", pdf(), pdf("two"), pdf("three"))])
  expect(got.errors).toEqual([])
  expect(got.sent.map(({ prompt }) => ids(prompt).length)).toEqual([3, 2, 0])
}))

test("another error of a replay that still has files is an ordinary one", () => conversation(async h => {
  h.failures.push(damaged("one"), overload)
  const parts: any[] = []
  for await (const part of (await h.model().doStream({ prompt: [say("compare", pdf(), pdf("two"))], headers, tools })).stream) parts.push(part)
  expect(h.sent).toHaveLength(2)
  expect(errors(parts).map(error => error.message)).toEqual([overload[0]])
}))

for (const last of [undefined, malformed]) test(`after five rejections in a row the turn goes on without any PDF, last replay fails=${!!last}`, () => conversation(async h => {
  const names = ["1", "2", "3", "4", "5", "6", "7", "8"]
  h.failures.push(...["1", "2", "3", "4", "5"].map(damaged), last)
  const got = await h.ask([say("compare", ...names.map(pdf))])
  expect(got.sent.map(({ prompt }) => ids(prompt).map(name => name[0]).join(""))).toEqual(["12345", "23456", "34567", "45678", "5678", ""])
  expect(got.errors.map(error => error.message)).toEqual(last ? [`${exhausted}Kiro rejected the request again without its PDFs`] : [])
  const held = "Kiro rejected several PDFs of this message"
  for (const id of ["6", "7", "8"]) expect(shown(got.sent[5]!.prompt)).toContain(refused(held, `${id}.pdf`))
  expect(shown(got.sent[5]!.prompt)).toContain(refused(`Kiro says that it is damaged or not a PDF${noHelp}`, "5.pdf"))
  if (!last) expect(got.warnings).toHaveLength(8)
}))

for (const failure of [noModel, fileType("one"), malformed]) test(`the model auto is asked again with the next message: ${failure[0].slice(0, 20)}`, () => conversation(async h => {
  h.failures.push(failure)
  const first = [say("read", pdf())], got = await h.ask(first)
  expect(got.sent.map(({ prompt }) => ids(prompt))).toEqual([[docName("one")], []])
  expect(shown(got.sent[1]!.prompt)).not.toContain(noHelp)
  expect((await h.ask([...first, answer, say("again", pdf())])).sent.map(({ prompt }) => ids(prompt))).toEqual([[docName("one")]])
}, { modelId: "auto" }))

test("the last replay is recovered as usual when its session is lost", () => conversation(async h => {
  h.failures.push(size(), (message, process) => process.notify("session/update",
    { sessionId: message.params.sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } }))
  const got = await h.ask([say("read", pdf())])
  expect(got.errors).toEqual([])
  expect(got.sent.map(({ prompt }) => ids(prompt))).toEqual([[docName("one")], [], []])
}))

test("two streams that see one rejection take one step", async () => {
  const h = await heldCallsFixture("v3", ["call"])
  try {
    const old = say("read", pdf("old")), history = [old, answer, say("new", pdf())]
    const first = h.send([old]); await first; h.settle(); await Bun.sleep(5)
    follow(h, { call: "second", then: pages }, "answer")
    await h.send(history)
    const { parts } = await h.send([...history, calls("second"), results({ second: { type: "text", value: "B" } })])
    expect(errors(parts)).toEqual([])
    expect(h.prompts.map(({ prompt }) => ids(prompt))).toEqual([[docName("old")], [docName("one")], [docName("one")]])
  } finally { await h.dispose() }
})

test("the marks of a client are bounded, and a new process starts without counts", async () => {
  const owner = {}, turn = () => Object.assign(newPdfTurn(), { modelId: "m" })
  const reject = (hash: string) => { const own = turn(); own.sent.set(hash, `x-${hash}`); rejectPdfs(own, new KiroACPError(password[0], -32000, { errorType: password[1] }), undefined); notePdfAnswer(owner, own) }
  for (let index = 0; index <= 1_000; index++) reject(String(index))
  expect(pdfRefusal(owner, "m", turn())("0")).toBeUndefined()
  expect(pdfRefusal(owner, "m", turn())("1")).toBeDefined()
  await conversation(async h => {
    const [{ session }] = (await h.ask([say("read", pdf())])).sent as any
    h.processes[0]!.exit(1); await Bun.sleep(5)
    await h.client.start()
    expect(h.client.getSessionMedia(session)).toBeUndefined()
  })
})

import { afterAll, beforeAll, expect, spyOn, test } from "bun:test"
import { generateText, isStepCount, jsonSchema, NoObjectGeneratedError, Output, streamText, tool } from "ai-sdk-7"
import { ACPClient } from "../src/acp-client"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { calls, heldCallsFixture, PNG, results, tools, user } from "./held-calls-fixture"
import { acceptDocuments, v3Harness, type FakeACPProcess } from "./v3-fixtures"

let refuseDocuments: () => void
beforeAll(() => { refuseDocuments = acceptDocuments() })
afterAll(() => refuseDocuments())

const engines = ["v2", "v3"] as const
const headers = { "x-session-affinity": "conversation", "x-opencode-session-id": "host" }
const image = Buffer.from("image"), pdf = Buffer.from("%PDF-1.7\n1 0 obj<</Type/Page>>endobj")
const schema = { type: "object" as const, properties: { name: { type: "string" as const }, note: { type: "string" as const } }, required: ["name"] }
const person = { name: "Zoë", note: "says \"{hi}\"\n```json" }
const format = { type: "json" as const, schema, name: "person", description: "A person." }
const object = Output.object({ schema: jsonSchema<typeof person>(schema) })

const say = (process: FakeACPProcess, sessionId: string, ...chunks: string[]) => {
  for (const text of chunks) process.notify("session/update", { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } })
}
const answers = (...chunks: string[]) => (message: any, process: FakeACPProcess) => {
  say(process, message.params.sessionId, ...chunks)
  process.reply(message.id, { stopReason: "end_turn" })
}
const fenced = (value: unknown) => ["`", "``js", "on\n", ...JSON.stringify(value, null, 2).match(/[^]{1,3}/g)!, "\n```", "\nDone."]
/** The texts of a prompt, and how often each prompt has an instruction. */
const texts = (prompt: any): string => prompt.prompt.map((block: any) => block.text ?? "").join("\n")
const notes = (prompts: any[]) => prompts.map(prompt => texts(prompt).split("<response_format>").length - 1)

/** A fixture whose every prompt gets the given answer. */
async function answering(engine: "v2" | "v3", ...chunks: string[]) {
  const h = await heldCallsFixture(engine, [], { requests: false })
  h.handle((message, process) => {
    if (message.method !== "session/prompt") return
    h.prompts.push(message.params); answers(...chunks)(message, process); return true
  })
  return h
}

const outputs = [
  ["object", object, person, person],
  ["array", Output.array({ element: jsonSchema<typeof person>(schema) }), { elements: [person, { name: "B" }] }, [person, { name: "B" }]],
  ["choice", Output.choice({ options: ["sunny", "rainy"] }), { result: "rainy" }, "rainy"],
  ["json", Output.json(), [1, { a: null }], [1, { a: null }]],
] as Array<[string, any, unknown, unknown]>

for (const engine of engines) {
  for (const [name, output, value, expected] of outputs) {
    test(`${engine}: generateText and streamText give an ${name} output`, async () => {
      const h = await answering(engine, ...fenced(value))
      try {
        const generated = await generateText({ model: h.model, headers, prompt: "go", output })
        expect(generated.output).toEqual(expected)
        expect(generated.text).toBe(JSON.stringify(value, null, 2))
        const streamed = streamText({ model: h.model, headers, prompt: "go", output })
        const partial: unknown[] = []
        for await (const part of streamed.partialOutputStream) partial.push(part)
        expect(await streamed.output).toEqual(expected)
        expect(partial.at(-1)).toEqual(expected)
        expect(notes(h.prompts)).toEqual([1, 1])
      } finally { await h.dispose() }
    })
  }

  test(`${engine}: partial outputs only grow`, async () => {
    const h = await answering(engine, ...JSON.stringify(person).match(/[^]{1,3}/g)!, " Done.")
    try {
      const partial: any[] = []
      for await (const part of streamText({ model: h.model, headers, prompt: "go", output: object }).partialOutputStream) partial.push(part)
      expect(partial.length).toBeGreaterThan(5)
      for (const [index, part] of partial.entries()) for (const key of ["name", "note"] as const) {
        expect(person[key].startsWith(part[key] ?? "")).toBe(true)
        expect((part[key] ?? "").length).toBeGreaterThanOrEqual((partial[index - 1]?.[key] ?? "").length)
      }
    } finally { await h.dispose() }
  })

  test(`${engine}: a host tool runs before the object`, async () => {
    const h = await heldCallsFixture(engine, ["held"])
    try {
      const result = await generateText({ model: h.model, headers, prompt: "go", output: object, stopWhen: isStepCount(3), tools: { echo: tool({
        inputSchema: jsonSchema<Record<string, never>>({ type: "object" }),
        execute: async () => {
          void h.responses.get("held")!.then(() => { say(h.processes[0]!, h.prompts[0].sessionId, ...fenced(person)); h.settle() })
          return "ran"
        },
      }) } })
      expect(result.steps).toHaveLength(2)
      expect(result.output).toEqual(person)
      expect(notes(h.prompts)).toEqual([1])
      expect(texts(h.prompts[0])).toContain("Use tools first if you need them. Your final answer")
    } finally { await h.dispose() }
  })

  const ask = async (h: Awaited<ReturnType<typeof heldCallsFixture>>, prompt: any[], responseFormat?: any) => {
    const parts: any[] = []
    for await (const part of (await h.model.doStream({ tools, prompt, headers, responseFormat })).stream) parts.push(part)
    expect(parts.filter(part => part.type === "error")).toEqual([])
    return parts.map(part => part.delta && part.type === "text-delta" ? part.delta : "").join("")
  }
  const task = user("task"), done = (id: string) => [calls(id), results({ [id]: { type: "text", value: `OUTPUT ${id}` } })]
  const json = JSON.stringify(person, null, 2), other = { type: "json", schema: { type: "object" } }

  for (const [name, before] of [["no format", undefined], ["another format", other]] as const)
    test(`${engine}: a format that replaces ${name} during a tool turn reaches Kiro once`, async () => {
      const h = await heldCallsFixture(engine, ["held"])
      try {
        await ask(h, [task], before)
        h.next((_, process) => { h.announce(["next"], process); void h.hold("next") })
        await ask(h, [task, ...done("held")], format)
        expect(notes(h.prompts)).toEqual([before ? 1 : 0, 1])
        expect(texts(h.prompts[1])).toContain("OUTPUT held")
        expect(texts(h.prompts[1])).toContain(JSON.stringify(schema))
        expect(texts(h.prompts[1])).not.toMatch(/image|file/)
        expect(h.prompts[1].prompt).toHaveLength(1)
        void h.responses.get("next")!.then(() => { say(h.processes[0]!, h.prompts[1].sessionId, ...fenced(person)); h.settle() })
        expect(await ask(h, [task, ...done("held"), ...done("next")], structuredClone(format))).toBe(json)
        expect(await h.responses.get("next")).toEqual({ status: "success", result: "OUTPUT next" })
        expect(h.prompts).toHaveLength(2)
        expect(h.cancelled).toEqual([])
      } finally { await h.dispose() }
    })

  test(`${engine}: the same format, or none, continues a tool turn without a prompt`, async () => {
    for (const next of [format, undefined]) {
      const h = await heldCallsFixture(engine, ["held"])
      try {
        await ask(h, [task], format)
        void h.responses.get("held")!.then(() => { say(h.processes[0]!, h.prompts[0].sessionId, ...fenced(person)); h.settle() })
        expect(await ask(h, [task, ...done("held")], next)).toBe(next ? json : fenced(person).join(""))
        expect(notes(h.prompts)).toEqual([1])
      } finally { await h.dispose() }
    }
  })

  test(`${engine}: a new format reaches Kiro after its prompt has ended`, async () => {
    const h = await heldCallsFixture(engine, ["held"])
    try {
      await ask(h, [task])
      const turns = Reflect.get(h.model, "pendingTurns") as Map<string, any>, [turn] = turns.values()
      say(h.processes[0]!, h.prompts[0].sessionId, "An early answer.")
      h.settle()
      for (let i = 0; i < 200 && turns.size && !turn.settled; i++) await Bun.sleep(5)
      h.next(answers(...fenced(person)))
      expect(await ask(h, [task, ...done("held")], format)).toContain(json)
      expect(notes(h.prompts)).toEqual([0, 1])
      expect(texts(h.prompts[1])).toContain("OUTPUT held")
    } finally { await h.dispose() }
  })

  for (const ended of [false, true]) test(`${engine}: a new format reaches Kiro when the call was given up (prompt ended: ${ended})`, async () => {
    const h = await heldCallsFixture(engine, ["held", "gone"])
    try {
      await ask(h, [task])
      const turns = Reflect.get(h.model, "pendingTurns") as Map<string, any>, [turn] = turns.values()
      h.client.getIPCServer()!.cancelToolCall("gone")
      if (ended) {
        h.settle()
        for (let i = 0; i < 200 && turns.size && !turn.settled; i++) await Bun.sleep(5)
      }
      h.next(answers(...fenced(person)))
      const both = [calls("held", "gone"), results({ held: { type: "text", value: "OUTPUT held" }, gone: { type: "text", value: "LATE" } })]
      expect(await ask(h, [task, ...both], format)).toBe(json)
      expect(notes(h.prompts)).toEqual([0, 1])
      expect(texts(h.prompts[1])).toContain("OUTPUT held")
      // An ended v3 turn is told only what it can still use.
      expect(texts(h.prompts[1]).includes("Tool execution was cancelled")).toBe(engine === "v2" || !ended)
      expect(texts(h.prompts[1])).not.toContain("LATE")
    } finally { await h.dispose() }
  })

  test(`${engine}: files of a message come before the instruction`, async () => {
    const h = await answering(engine, JSON.stringify(person))
    try {
      const result = await generateText({ model: h.model, headers, output: object, messages: [{ role: "user", content: [
        { type: "text", text: "look" }, { type: "file", data: image, mediaType: "image/png" },
        ...(engine === "v3" ? [{ type: "file" as const, data: pdf, mediaType: "application/pdf", filename: "a.pdf" }] : []),
      ] }] })
      expect(result.output).toEqual(person)
      const blocks = h.prompts[0].prompt.map((block: any) => block.type)
      expect(blocks.slice(-2)).toEqual([engine === "v3" ? "resource" : "image", "text"])
      expect(h.prompts[0].prompt.at(-1).text).toStartWith("<response_format>\n")
      expect(notes(h.prompts)).toEqual([1])
    } finally { await h.dispose() }
  })

  test(`${engine}: the prompt with an image of a tool has the instruction too`, async () => {
    const h = await heldCallsFixture(engine, ["held"])
    try {
      h.next(answers(...fenced(person)))
      const result = await generateText({ model: h.model, headers, prompt: "go", output: object, stopWhen: isStepCount(3), tools: { echo: tool({
        inputSchema: jsonSchema<Record<string, never>>({ type: "object" }),
        execute: async () => "ran",
        toModelOutput: () => ({ type: "content", value: [{ type: "file", mediaType: "image/png", data: { type: "data", data: image.toString("base64") } }] }),
      }) } })
      expect(result.output).toEqual(person)
      expect(notes(h.prompts)).toEqual([1, 1])
      expect(h.prompts[1].prompt.map((block: any) => block.type)).toEqual(["text", "image", "text"])
    } finally { await h.dispose() }
  })

  test(`${engine}: an answer in prose is an error with its text`, async () => {
    const prose = "Sorry, {name} is not known.\n", h = await answering(engine, ...prose.match(/.{1,4}|\n/g)!)
    try {
      const error = await generateText({ model: h.model, headers, prompt: "go", output: object }).then(result => result.output).catch(error => error)
      expect(NoObjectGeneratedError.isInstance(error)).toBe(true)
      expect(error.text).toBe(prose)
    } finally { await h.dispose() }
  })

  test(`${engine}: the instruction is neither in the next prompt nor in a replay`, async () => {
    const h = await answering(engine, JSON.stringify(person))
    try {
      const prompt = [user("first")], answer = { role: "assistant", content: [{ type: "text", text: JSON.stringify(person) }] }
      await h.model.doGenerate({ prompt, tools, headers, responseFormat: format })
      prompt.push(answer, user("second"))
      await h.model.doGenerate({ prompt, tools, headers })
      expect(h.prompts[1].sessionId).toBe(h.prompts[0].sessionId)
      expect(h.prompts[1].prompt).toEqual([{ type: "text", text: "second" }])
      prompt.push(answer, user("third"))
      await h.model.doGenerate({ prompt, tools, headers: { ...headers, "x-session-reset": "true" }, responseFormat: { type: "text" } })
      expect(h.prompts[2].sessionId).not.toBe(h.prompts[0].sessionId)
      expect(texts(h.prompts[2])).toContain("User: first")
      prompt.push(answer, user("fourth"))
      await h.model.doGenerate({ prompt, tools, headers: { ...headers, "x-session-reset": "true" }, responseFormat: format })
      expect(texts(h.prompts[3])).toContain("User: first")
      expect(h.prompts[3].prompt).toHaveLength(1)
      expect(texts(h.prompts[3])).toEndWith("</response_format>")
      expect(notes(h.prompts)).toEqual([1, 0, 0, 1])
    } finally { await h.dispose() }
  })

  test(`${engine}: doGenerate and doStream take the format of the call`, async () => {
    const h = await answering(engine, ...fenced(person))
    try {
      const json = JSON.stringify(person, null, 2)
      const generated = await h.model.doGenerate({ prompt: [user("go")], responseFormat: format })
      expect(generated.content).toEqual([{ type: "text", text: json }])
      expect(generated.warnings).toEqual([])
      expect(h.prompts[0].prompt).toEqual([{ type: "text", text: `go

<response_format>
This applies only to your answer to this message, not to later messages.
Your final answer must be exactly one JSON value that matches this JSON Schema:
${JSON.stringify(schema)}
Name: person
Description: A person.
Write only that JSON, with no text before or after it, and do not wrap it in a Markdown code fence; Markdown inside JSON strings is fine. Leave out optional properties that you have no value for.
</response_format>` }])
      const { stream, request } = await h.model.doStream({ prompt: [user("go")], responseFormat: format })
      expect(request).toEqual({ body: h.prompts[1].prompt[0].text })
      const parts: any[] = []
      for await (const part of stream) parts.push(part)
      expect(parts.map(part => part.type)).toEqual(["stream-start", "text-start", ...parts.slice(2, -2).map(() => "text-delta"), "text-end", "finish"])
      expect(parts.map(part => part.delta ?? "").join("")).toBe(json)
    } finally { await h.dispose() }
  })

  test(`${engine}: calls without tools and subagents get JSON from their own processes`, async () => {
    const h = await answering(engine, ...fenced(person)), other = h.client.clone()
    const ready = spyOn(ACPClient.prototype, "waitForSessionTools").mockResolvedValue(true)
    const model = new KiroACPLanguageModel("model", { client: h.client, getEphemeralClient: () => other, stall: { afterMs: 0 } })
    try {
      const content = [{ type: "text", text: JSON.stringify(person, null, 2) }]
      expect((await model.doGenerate({ prompt: [user("title")], headers, responseFormat: format })).content).toEqual(content as any)
      const child = { "x-session-affinity": "child", "x-opencode-session-id": "child", "x-parent-session-id": "host" }
      expect((await model.doGenerate({ prompt: [user("task")], tools, headers: child, responseFormat: format })).content).toEqual(content as any)
      expect(h.processes).toHaveLength(3)
      expect(notes(h.prompts)).toEqual([1, 1])
      expect(texts(h.prompts[1])).toContain("Use tools first")
    } finally { await model.shutdownSubClients(); await other.stop(); ready.mockRestore(); await h.dispose() }
  })

  test(`${engine}: a call without a format is as it was`, async () => {
    const h = await heldCallsFixture(engine, ["held"])
    try {
      const chunks = ["```json\n", "{\"a\":1}", "\n```", " Done."], history = [user("task"), calls("held"), results({ held: { type: "content", value: [PNG] } })]
      const first = await h.send([user("task")])
      expect(h.prompts[0].prompt).toEqual([{ type: "text", text: "task" }])
      expect(first).toEqual({ body: "task", parts: [
        { type: "stream-start", warnings: [] },
        { type: "tool-input-start", id: "held", toolName: "echo" }, { type: "tool-input-delta", id: "held", delta: "{}" },
        { type: "tool-input-end", id: "held" }, { type: "tool-call", toolCallId: "held", toolName: "echo", input: "{}" },
        { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_use" }, usage: expect.anything() }] })
      h.next(answers(...chunks))
      const { parts } = await h.send(history)
      expect(h.prompts[1].prompt).toEqual([{ type: "text", text: expect.stringMatching(/Do not start it over\.$/) }, { type: "image", data: PNG.data, mimeType: PNG.mediaType }])
      expect(parts).toEqual([
        { type: "stream-start", warnings: [] }, { type: "text-start", id: "txt-0" },
        ...chunks.map(delta => ({ type: "text-delta", id: "txt-0", delta })), { type: "text-end", id: "txt-0" },
        { type: "finish", finishReason: { unified: "stop", raw: "end_turn" }, usage: expect.anything(), 
          providerMetadata: { kiro: { turnWallMs: expect.any(Number),
            ...(engine === "v3" ? { contextUsagePercentage: null, turnDurationMs: null, credits: null, creditsUnit: null } : {}) } } }])
    } finally { await h.dispose() }
  })
}

test("a large schema takes its room from a replayed history", async () => {
  const h = v3Harness(), model = new KiroACPLanguageModel("model", { client: h.client, contextWindow: 10_000, stall: { afterMs: 0 } })
  const prompts: any[] = [], prompt = [user("old ".repeat(4000)), { role: "assistant", content: [{ type: "text", text: "yes" }] }, user("go")]
  h.handle((message, process) => {
    if (message.method !== "session/prompt") return
    prompts.push(message.params); answers("{}")(message, process); return true
  })
  try {
    await model.doGenerate({ prompt })
    await model.doGenerate({ prompt, responseFormat: { type: "json", schema: { type: "object", description: "x".repeat(28_000) } } })
    expect(texts(prompts[0])).toContain("old old")
    expect(texts(prompts[1])).not.toContain("old ".repeat(4000))
    expect(texts(prompts[1]).length).toBeLessThanOrEqual(40_000)
  } finally { await h.dispose() }
})

for (const failure of ["a crash", "a lost session"]) test(`v3: ${failure} before any output does not cost the object`, async () => {
  const h = v3Harness(), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } }), prompts: any[] = []
  h.handle((message, process) => {
    if (message.method !== "session/prompt") return
    prompts.push(message.params)
    if (prompts.length > 1) answers(...fenced(person))(message, process)
    else if (failure === "a crash") process.exit(1)
    else process.error(message.id, -32000, "Held elsewhere", { errorType: "SessionHeldElsewhereError" })
    return true
  })
  try {
    const { output } = await generateText({ model, headers, prompt: "go", output: object, maxRetries: 0 })
    expect(output).toEqual(person)
    expect(notes(prompts)).toEqual([1, 1])
  } finally { await h.dispose() }
})

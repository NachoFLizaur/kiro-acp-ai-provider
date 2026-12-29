import { describe, expect, test } from "bun:test"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { formatInstruction, jsonAnswer } from "../src/structured-output"

type Part = LanguageModelV3StreamPart
const object = { type: "json" as const, schema: { type: "object" as const } }
const enumeration = { type: "json" as const, schema: { enum: ["a", "b"] } }
const any = { type: "json" as const }
const usage = { inputTokens: {}, outputTokens: {} } as any
const finish: Part = { type: "finish", finishReason: { unified: "stop", raw: "end_turn" }, usage }
const start: Part = { type: "stream-start", warnings: [] }
const metadata = { kiro: { credits: 1.5 } }

const said = (...deltas: string[]): Part[] => [
  { type: "text-start", id: "t" }, ...deltas.map((delta): Part => ({ type: "text-delta", id: "t", delta })), { type: "text-end", id: "t" }]
const thought = (text: string, id = "r"): Part[] => [
  { type: "reasoning-start", id }, { type: "reasoning-delta", id, delta: text }, { type: "reasoning-end", id }]
const call: Part[] = [
  { type: "tool-input-start", id: "c", toolName: "echo" }, { type: "tool-input-delta", id: "c", delta: "{}" },
  { type: "tool-input-end", id: "c" }, { type: "tool-call", toolCallId: "c", toolName: "echo", input: "{}" }]
const source = (parts: Part[]) => new ReadableStream<Part>({ start(controller) { for (const part of parts) controller.enqueue(part); controller.close() } })
const collect = async (stream: ReadableStream<Part>) => { const parts: Part[] = []; for await (const part of stream) parts.push(part); return parts }
const run = (parts: Part[], format: Parameters<typeof jsonAnswer>[1] = object) => collect(jsonAnswer(source(parts), format))
const text = (parts: Part[]) => parts.flatMap(part => part.type === "text-delta" ? [part.delta] : []).join("")
const types = (parts: Part[]) => parts.map(part => part.type)

const nested = `{"user":{"name":"Zoë 🐈","tags":["a","b"]},"note":"say \\"hi\\" {[\\n\`\`\`json\\n{}\\n\`\`\` \\\\","n":-1.5e3,"ok":true,"none":null}`
const pretty = JSON.stringify(JSON.parse(nested), null, 2)
const cases: Array<[name: string, format: Parameters<typeof jsonAnswer>[1], answer: string, expected: string]> = [
  ["a nested object", object, nested, nested],
  ["a formatted object in white space", object, `\n ${pretty}\n\n`, pretty],
  ["a json fence", object, `\`\`\`json\n${pretty}\n\`\`\``, pretty],
  ["a fence in capitals", object, `\`\`\`JSON\r\n${nested}\r\n\`\`\`\n`, nested],
  ["a plain fence", object, `\`\`\`\n${nested}\n\`\`\``, nested],
  ["a fence without line breaks", object, `\`\`\`${nested}\`\`\``, nested],
  ["a fence of another name", object, `\`\`\`json5\n${nested}\n\`\`\``, nested],
  ["text after the object", object, `${nested}\n\nLet me know if {name} or [this] helps.`, nested],
  ["text after a fence", object, `\`\`\`json\n${nested}\n\`\`\`\nDone.`, nested],
  ["text before the object", object, `Here's the "result": ${nested}`, nested],
  ["text and a fence around the object", object, `Here is {the} result [1]:\n\`\`\`json\n${pretty}\n\`\`\`\nDone [2].`, pretty],
  ["a template at the start", object, `{name} is Zoë: ${nested}`, nested],
  ["an open bracket in the text", object, `Use [ to open: ${nested}`, nested],
  ["a citation before an object", object, `[1] says ${nested}`, nested],
  ["an empty object", object, "{ }", "{ }"],
  ["an array with a schema for an object", object, `[${nested}]`, `[${nested}]`],
  ["an array in text with a schema for an object", object, `It is [${nested}].`, `It is [${nested}].`],
  ["two objects", object, `${nested}\n{"b":2}`, `${nested}\n{"b":2}`],
  ["two objects in text", object, `Either {"a":1} or {"b":2}.`, `Either {"a":1} or {"b":2}.`],
  ["a broken second object", object, `${nested}\n{"b":2,}`, `${nested}\n{"b":2,}`],
  ["a second object with a bare key", object, `${nested}\nor { b: 2 }`, `${nested}\nor { b: 2 }`],
  ["a second object cut off", object, `${nested}\n{"b":{"c":2}`, `${nested}\n{"b":{"c":2}`],
  ["a second object cut off at its start", object, `${nested}\n{ `, `${nested}\n{ `],
  ["a second object behind an open interval", object, `${nested} in [0, 1) or {"b":2}`, `${nested} in [0, 1) or {"b":2}`],
  ["a fence and a second object", object, `\`\`\`json\n${nested}\n\`\`\`\n{"b":2}`, `\`\`\`json\n${nested}\n\`\`\`\n{"b":2}`],
  ["a fence and a broken second object", object, `\`\`\`json\n${nested}\n\`\`\`\n{"b":2,}`, `\`\`\`json\n${nested}\n\`\`\`\n{"b":2,}`],
  ["a fence and a second object cut off", object, `\`\`\`json\n${nested}\n\`\`\`\n{"b":`, `\`\`\`json\n${nested}\n\`\`\`\n{"b":`],
  ["a template and a citation after a fence", object, `\`\`\`json\n${nested}\n\`\`\`\nFor {name}, see [1].`, nested],
  ["a template and a citation after the value", any, `${nested} for {name}, see [1].\n[2] too`, nested],
  ["a citation right after the value", any, `${nested} [1]`, nested],
  ["text only", object, `Sorry, "I" can't {do} that.\n`, `Sorry, "I" can't {do} that.\n`],
  ["an empty answer", object, " \n", " \n"],
  ["an object cut off", object, `{"a":{"b":1},"c":"tr`, `{"a":{"b":1},"c":"tr`],
  ["a fenced object cut off", object, `\`\`\`json\n{"a":{"b":1},"c":"tr`, `\`\`\`json\n{"a":{"b":1},"c":"tr`],
  ["an object cut off in text", object, `Here: {"a":{"b":1},"c":"tr`, `Here: {"a":{"b":1},"c":"tr`],
  ["a part of a broken object", object, `Here: {"a":{"b":1},}`, `Here: {"a":{"b":1},}`],
  ["a broken object", object, `{"a":1,} and more`, `{"a":1,} and more`],
  ["a scalar with a schema for an object", object, ` 42 `, ` 42 `],
  ["an array", any, `[1, "]", {"a":[]}]`, `[1, "]", {"a":[]}]`],
  ["an array in a fence", any, "```json\n[1]\n```", "[1]"],
  ["a citation without a schema", any, "Sorry, see [1].", "Sorry, see [1]."],
  ["a citation at the start of a line", any, "Sorry:\n[1] says no.", "Sorry:\n[1] says no."],
  ["an array on its own lines", any, `Here [1]:\n  [1,\n {"a":2}] \nDone.`, `[1,\n {"a":2}]`],
  ["an array in a fence in text", any, "Here:\n```json\n[1]\n```\nDone.", "[1]"],
  ["a second array on its own lines", any, `[1]\n[2]`, `[1]\n[2]`],
  ["a second array cut off", any, `{"a":1}\n[2, {"b":3},`, `{"a":1}\n[2, {"b":3},`],
  ["an array cut off in text", any, `Here: [1, {"a":1},`, `Here: [1, {"a":1},`],
  ["a link at the start", any, `[docs](https://a.b) say {"a":1}`, `{"a":1}`],
  ["words in brackets at the start", any, `[the docs] say {"a":1}`, `{"a":1}`],
  ["an array of a literal", any, `[ null ] is all`, `[ null ]`],
  ["a string", any, ` "with {\\"a\\":1} in it"\n`, `"with {\\"a\\":1} in it"`],
  ["a number", any, "42\n", "42"],
  ["a number in a fence", any, "```json\n42\n```", "42"],
  ["null in a plain fence", any, "```\nnull\n```", "null"],
  ["a value of an enum", enumeration, `"a"\n`, `"a"`],
]

describe("the JSON of an answer", () => {
  for (const [name, format, answer, expected] of cases) test(name, async () => {
    const units = Array.from({ length: answer.length }, (_, index) => answer[index]!)
    for (const deltas of [[answer], units]) {
      const once = await run([start, ...said(...deltas), finish], format)
      expect(text(once)).toBe(expected)
      expect(types(once).filter(type => type !== "text-delta")).toEqual(["stream-start", "text-start", "text-end", "finish"])
      expect(once.every(part => part.type !== "text-delta" || part.delta !== "")).toBe(true)
      expect(text(await collect(jsonAnswer(jsonAnswer(source([start, ...said(...deltas), finish]), format), format)))).toBe(expected)
    }
    for (let at = 1; at < answer.length; at++)
      expect(text(await run([...said(answer.slice(0, at), answer.slice(at)), finish], format))).toBe(expected)
  })

  test("grows with the answer and stops at its end", async () => {
    let input!: ReadableStreamDefaultController<Part>
    const reader = jsonAnswer(new ReadableStream<Part>({ start(controller) { input = controller } }), object).getReader()
    const push = (delta: string) => input.enqueue({ type: "text-delta", id: "t", delta })
    input.enqueue({ type: "text-start", id: "t" })
    expect((await reader.read()).value).toEqual({ type: "text-start", id: "t" })
    for (const [delta, shown] of [["\n{\"a", "{\"a"], ["\":1", "\":1"], ["}\nDo", "}"]] as const) {
      push(delta)
      expect((await reader.read()).value).toEqual({ type: "text-delta", id: "t", delta: shown })
    }
    push("ne.")
    input.enqueue(finish)
    expect((await reader.read()).value).toEqual({ type: "text-end", id: "t" })
    expect((await reader.read()).value).toEqual(finish)
  })

  test("takes text split by reasoning as one and keeps the metadata of its end", async () => {
    const parts = await run([
      start, ...said("\n{\"a\":"), ...thought("is it {\"b\":2}?"), ...said("1"), ...thought("no output", "stall"),
      { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "}\nDone." },
      { type: "text-end", id: "t", providerMetadata: metadata }, finish])
    expect(parts).toEqual([
      start, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "{\"a\":" }, ...thought("is it {\"b\":2}?"),
      { type: "text-delta", id: "t", delta: "1" }, ...thought("no output", "stall"), { type: "text-delta", id: "t", delta: "}" },
      { type: "text-end", id: "t", providerMetadata: metadata }, finish])
  })

  test("uses the first id for text that goes on with another one", async () => {
    const [begin, ...rest] = said("1}").map(part => ({ ...part, id: "recovered" }) as Part)
    expect(await run([...said("{\"a\":"), begin!, ...rest, finish])).toEqual([...said("{\"a\":", "1}"), finish])
  })

  test("never searches reasoning", async () => {
    const parts = [start, ...thought("{\"a\":1}"), ...said("No."), finish]
    expect(await run(parts)).toEqual(parts)
    expect(await run([start, ...thought("{\"a\":1}"), finish])).toEqual([start, ...thought("{\"a\":1}"), finish])
  })

  for (const [name, spoken] of [
    ["prose with an object", "I will use {\"a\":1} now."], ["a fenced number", "```\n42\n```"], ["a fenced object", "```json\n{\"a\":1}\n```\n"], ["text after an object", "{\"a\":1} is what I need."],
  ] as const) test(`leaves the text before a tool call alone: ${name}`, async () => {
    const parts = await run([start, ...said(...spoken), ...call, finish])
    expect(text(parts)).toBe(spoken)
    expect(types(parts).filter(type => type !== "text-delta")).toEqual(["stream-start", "text-start", "text-end", ...types(call), "finish"])
    expect(parts.slice(-5)).toEqual([...call, finish])
  })

  test("passes on held text before an error", async () => {
    const error: Part = { type: "error", error: new Error("lost") }
    expect(await run([start, ...said("Here: {\"a\":1}"), error, finish])).toEqual([start, ...said("Here: {\"a\":1}"), error, finish])
    expect(text(await run([...said("{\"a\":1}", " and"), error]))).toBe("{\"a\":1} and")
    expect(text(await run([...said("```json\n", "{\"a\":1}", "\n```"), error]))).toBe("```json\n{\"a\":1}\n```")
    expect(await run(said("Here: {\"a\":1}"))).toEqual(said("Here: {\"a\":1}"))
  })

  for (const spoken of ["```json\n{\"a\":1}\n```", "{\"a\":1} and", "Here: {\"a\":1}", "{\"a\":"]) test(`passes on held text before the stream fails: ${JSON.stringify(spoken)}`, async () => {
    const failure = new Error("gone"), input = [start, ...said(...spoken).slice(0, -1)]
    const reader = jsonAnswer(new ReadableStream<Part>({
      pull(controller) { const part = input.shift(); if (!part) throw failure; controller.enqueue(part) },
    }, { highWaterMark: 0 }), object).getReader()
    const parts: Part[] = []
    let error: unknown
    // Slower than the source, so that a part still queued at the failure would be lost.
    for (;;) try {
      const { done, value } = await reader.read()
      if (done) break
      parts.push(value)
      await new Promise(resolve => setImmediate(resolve))
    } catch (reason) { error = reason; break }
    expect(error).toBe(failure)
    expect(text(parts)).toBe(spoken)
    expect(parts.at(-1)).toEqual({ type: "text-end", id: "t" })
  })

  test("reads only on demand, and passes on a cancellation and a failure", async () => {
    let pulls = 0, reason: unknown
    const endless = new ReadableStream<Part>({
      pull(controller) { pulls++; controller.enqueue({ type: "reasoning-delta", id: "r", delta: "." }) },
      cancel(value) { reason = value },
    }, { highWaterMark: 0 })
    const reader = jsonAnswer(endless, object).getReader()
    await new Promise(resolve => setImmediate(resolve))
    expect(pulls).toBe(0)
    await reader.read(); await reader.read()
    expect(pulls).toBe(2)
    await reader.cancel("enough")
    expect(reason).toBe("enough")
    const failure = new Error("gone")
    await expect(collect(jsonAnswer(new ReadableStream<Part>({ pull() { throw failure } }), object))).rejects.toBe(failure)
  })

  test("long and hostile text takes one pass", async () => {
    const size = 200_000
    for (const answer of [
      `x${"[".repeat(size)}`, `x${"{\"a\":".repeat(size)}`, `x${"[\"".repeat(size)}`, `x${"[]".repeat(size)}`, `x${"[ x ".repeat(size)}`, `x${"{ x ".repeat(size)}`, `x${"{x".repeat(size)}`, `{${" x".repeat(size)}`,
      `x${"[".repeat(size)}${"]".repeat(size)}`, "[".repeat(size), " ".repeat(size), `{${" ".repeat(size)}`, "```".repeat(size),
    ]) {
      const parts = [...said(...answer.match(/[^]{1,2}/g)!), finish]
      expect(text(await run(parts))).toBe(answer)
    }
  }, 60_000)
})

test("the instruction names tools, schema, name and description only when there are any", () => {
  const schema = { type: "object" as const, properties: { a: { type: "string" as const } } }
  expect(formatInstruction({ type: "json", schema, name: "person", description: "A person." }, true)).toBe(`<response_format>
This applies only to your answer to this message, not to later messages.
Use tools first if you need them. Your final answer must be exactly one JSON value that matches this JSON Schema:
{"type":"object","properties":{"a":{"type":"string"}}}
Name: person
Description: A person.
Write only that JSON, with no text before or after it, and do not wrap it in a Markdown code fence; Markdown inside JSON strings is fine. Leave out optional properties that you have no value for.
</response_format>`)
  expect(formatInstruction(any, false)).toBe(`<response_format>
This applies only to your answer to this message, not to later messages.
Your final answer must be exactly one JSON value.
Write only that JSON, with no text before or after it, and do not wrap it in a Markdown code fence; Markdown inside JSON strings is fine. Leave out optional properties that you have no value for.
</response_format>`)
})

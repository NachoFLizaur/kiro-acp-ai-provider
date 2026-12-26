import { afterAll, beforeAll, expect, spyOn, test } from "bun:test"
import { mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { inflateSync } from "node:zlib"
import { cases } from "../scripts/live/cases"
import { Harness, runCases } from "../scripts/live/harness"
import { parse } from "../scripts/live/run"
import * as sdk from "../src/index"
import { acceptDocuments, v3Harness } from "./v3-fixtures"

let refuseDocuments: () => void
beforeAll(() => { refuseDocuments = acceptDocuments() })
afterAll(() => refuseDocuments())

/** Read the text of a complete PDF; a cut-off one has no end. */
const readPdf = (blob: string): string | undefined => {
  const file = Buffer.from(blob, "base64").toString("latin1")
  if (!file.trimEnd().endsWith("%%EOF")) return
  const [, body] = file.split("stream\n")
  return /\((.*)\) Tj/.exec(inflateSync(Buffer.from(body!.split("\nendstream")[0]!, "latin1")).toString())![1]
}

/** Run live cases against a Kiro that reads and rejects PDFs as the real one does. */
async function live(engine: "v2" | "v3", names: string[], lenient = false) {
  const f = v3Harness({ engine }), variables = ["KIRO_LIVE_ROOT", "KIRO_LIVE_REPORT", "KIRO_LIVE_ARGV", "TMPDIR"], before = variables.map(name => process.env[name])
  Object.assign(process.env, { KIRO_LIVE_ROOT: f.cwd, KIRO_LIVE_REPORT: join(f.cwd, "report.json"), KIRO_LIVE_ARGV: join(f.cwd, "argv.jsonl"), TMPDIR: join(f.cwd, "tmp") })
  mkdirSync(join(f.cwd, "project")); mkdirSync(join(f.cwd, "tmp"))
  const h = new Harness({ ...parse(["--engine", engine]), model: "model", effort: "medium" }, sdk), rows = spyOn(h as any, "rows").mockReturnValue([])
  const prompts: any[] = []
  let held = 0
  f.handle((message, kiro) => {
    if (message.method === "session/cancel" && held) { kiro.reply(held, { stopReason: "cancelled" }); held = 0; return true }
    if (message.method !== "session/prompt") return
    const { sessionId, prompt } = message.params, shown = prompt.map((block: any) => block.text ?? "").join("\n")
    prompts.push(message.params)
    const update = (value: unknown) => kiro.notify("session/update", { sessionId, update: value })
    if (shown.includes("Call alpha once") && prompts.length === 1) {
      const [{ name, args }] = kiro.loaded.get(sessionId)!, path = args[args.indexOf("--tools") + 1], file = JSON.parse(readFileSync(path, "utf8"))
      held = message.id
      update({ sessionUpdate: "tool_call", toolCallId: "kiro-alpha", toolName: "alpha", rawInput: {}, _meta: { kiro: { serverName: name } } })
      update({ sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage" } } })
      void fetch(`http://127.0.0.1:${file.ipcPort}/tool/pending`, { method: "POST", headers: { authorization: `Bearer ${file.ipcSecret}` },
        body: JSON.stringify({ callId: "alpha", toolName: "alpha", args: {}, laneId: path, laneGeneration: file.laneGeneration }) }).catch(() => {})
      return true
    }
    const document = prompt.find((block: any) => block.type === "resource"), word = document && readPdf(document.resource.blob)
    if (document && word === undefined && !lenient) {
      kiro.error(message.id, -32000, "Improperly formed request. (Request ID: x)", { errorType: "BedrockValidationError" })
      return true
    }
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: word ?? /PLAIN-[\w-]+/.exec(shown)?.[0] ?? "I cannot read it" } })
    kiro.reply(message.id, { stopReason: "end_turn" })
    return true
  })
  try {
    await runCases(h, names.map(name => cases.find(item => item.name === name)!))
    return { rows: h.report.cases, prompts }
  } finally {
    try { await h.close().catch(() => {}) } finally {
      rows.mockRestore(); await f.dispose()
      variables.forEach((name, index) => { if (before[index] === undefined) delete process.env[name]; else process.env[name] = before[index] })
    }
  }
}

for (const [name, count] of [["pdf-attached", 1], ["pdf-tool", 2], ["pdf-rejected", 3]] as const)
  test(`the live ${name} case passes with a Kiro that reads PDFs`, async () => {
    const { rows, prompts } = await live("v3", [name])
    expect(rows.map(({ result, prompts, detail }) => [result, prompts, result === "PASS" ? "" : detail])).toEqual([["PASS", count, ""]])
    expect(cases.find(item => item.name === name)!.prompts).toBe(count)
    for (const { prompt } of prompts) for (const block of prompt) if (block.type === "resource") {
      const word = readPdf(block.resource.blob)
      if (word) expect(Buffer.from(block.resource.blob, "base64").toString("latin1")).not.toContain(word)
    }
  })

test("the live PDF cases send nothing on v2 and do not count an accepted broken file as a pass", async () => {
  const { rows, prompts } = await live("v2", ["pdf-attached", "pdf-tool", "pdf-rejected"])
  expect(rows.map(({ result }) => result)).toEqual(["SKIP", "SKIP", "SKIP"])
  expect(prompts).toEqual([])
  expect((await live("v3", ["pdf-rejected"], true)).rows.map(({ result }) => result)).toEqual(["SKIP"])
})

test("the prompt cap, the table and the sum in the live guide agree with the cases", () => {
  const guide = readFileSync(new URL("../scripts/live/README.md", import.meta.url), "utf8")
  const sum = cases.reduce((total, item) => total + item.prompts, 0), { maxPrompts } = parse([])
  expect(sum).toBeLessThanOrEqual(maxPrompts)
  expect(guide).toContain(`The hard default cap is **${maxPrompts} ACP prompts**`)
  expect(guide).toContain(`isolated-case maxima sum to ${sum};`)
  expect(guide).toContain(`The ${maxPrompts} global cap`)
  for (const [, names, count] of guide.matchAll(/^\| ([a-z-]+(?:, [a-z-]+)*) \| (\d)(?: each)? \|$/gm))
    for (const name of names!.split(", ")) expect([name, cases.find(item => item.name === name)?.prompts]).toEqual([name, Number(count)])
  for (const { name } of cases) expect(guide).toContain(name)
})

import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { readStallHintDetail, STALL_HINT_MAX_CHARS } from "../src/kiro-log-hint"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Engine } from "../src/kiro-engine"
import { v3Harness, v3Initialize } from "./v3-fixtures"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
function logFile(text: string) {
  const dir = mkdtempSync(join(tmpdir(), "v3-log-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "kiro.log")
  writeFileSync(path, text)
  return path
}
const since = Date.UTC(2026, 11, 10, 12)
function line(timestamp: number, level: string, message: string) {
  return JSON.stringify({ timestamp: new Date(timestamp).toISOString(), level, message })
}

test("v3 reads the latest timestamped ERROR and strips untrusted controls", async () => {
  const text = [line(since - 1, "ERROR", "stale failure"), line(since, "ERROR", "first failure"),
    line(since + 1, "error", "\x1b[31mModelOverloadedError\x1b[0m\n retrying\x00\x07"), line(since + 2, "WARN", "later warning"), "malformed", "null",
    JSON.stringify({ timestamp: "invalid", level: "ERROR", message: "invalid date" }),
  ].join("\n") + "\n"
  const path = logFile(text)
  expect(await readStallHintDetail(since, path, "jsonl")).toEqual({ hint: `${new Date(since + 1).toISOString()} ERROR ModelOverloadedError retrying`, reason: "ModelOverloaded" })
  expect(readFileSync(path, "utf8")).toBe(text)
})

test("concurrent JSON readers share safe bytes without dropping a caller's hint", async () => {
  const path = logFile(line(since, "ERROR", "ModelOverloadedError") + "\n")
  const results = await Promise.all([readStallHintDetail(since, path, "jsonl"), readStallHintDetail(since, path, "jsonl"), readStallHintDetail(since + 1, path, "jsonl")])
  expect(results.map(result => result?.reason)).toEqual(["ModelOverloaded", "ModelOverloaded", undefined])
  symlinkSync(path, `${path}.link`)
  expect(await readStallHintDetail(since, `${path}.link`, "jsonl")).toBeUndefined()
})

test("v3 ignores stale, malformed and non-error JSON records", async () => {
  const path = logFile([line(since - 1, "ERROR", "too old"), line(since, "INFO", "not an error"),
    JSON.stringify({ timestamp: "2026-12-10T12:00:00.000Z trailing", level: "ERROR", message: "bad timestamp" }),
    JSON.stringify({ timestamp: new Date(since).toISOString(), level: "ERROR", message: { error: "not text" } }), "[ERROR] no timestamp", "{}",
  ].join("\n"))
  expect(await readStallHintDetail(since, path, "jsonl")).toBeUndefined()
  expect(await readStallHintDetail(since, `${path}.missing`, "jsonl")).toBeUndefined()
})

test("v3 derives the full reason before truncating its bounded display hint", async () => {
  const path = logFile(line(since, "ERROR", "x".repeat(200) + " kind: ModelOverloadedError"))
  const detail = await readStallHintDetail(since, path, "jsonl")
  expect(detail?.hint).toHaveLength(STALL_HINT_MAX_CHARS)
  expect(detail?.hint.endsWith("...")).toBe(true)
  expect(detail?.reason).toBe("ModelOverloaded")
})

test("v3 log reads stay within the bounded tail and reject a partial first record", async () => {
  const path = logFile(line(since, "ERROR", "outside the tail") + "\n" + line(since, "ERROR", "x".repeat(70000)))
  expect(await readStallHintDetail(since, path, "jsonl")).toBeUndefined()
  writeFileSync(path, line(since, "ERROR", "x".repeat(70000)) + "\n" + line(since + 1, "ERROR", "inside the tail"))
  expect((await readStallHintDetail(since, path, "jsonl"))?.hint).toContain("inside the tail")
})

test("v3 uses only an advertised absolute log directory", () => {
  expect(v3Engine.stallLog()).toBeUndefined()
  expect(v3Engine.stallLog("relative/logs")).toBeUndefined()
  expect(v3Engine.stallLog(tmpdir())).toEqual({ path: join(tmpdir(), "kiro.log"), format: "jsonl" })
})

for (const windows of [1, 2]) test(`v3 watchdog reads the process log and keeps reasons local across ${windows} windows`, async () => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  let id = -1, sessionId = "", timer: ReturnType<typeof setTimeout> | undefined
  cleanups.push(() => clearTimeout(timer))
  h.handle((m, p) => {
    if (m.method === "initialize") {
      p.reply(m.id, { ...v3Initialize, agentCapabilities: { ...v3Initialize.agentCapabilities, _meta: { kiro: { strictSessionLoad: true, logging: { logDir: h.cwd } } } } })
      return true
    }
    if (m.method !== "session/prompt") return
    id = m.id; sessionId = m.params.sessionId
    writeFileSync(join(h.cwd, "kiro.log"), line(Date.now(), "ERROR", "\x1b[31mModelOverloadedError\x1b[0m\n retrying"))
    timer = setTimeout(() => p.reply(id, { stopReason: "end_turn" }), 2000)
    return true
  })
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 10 } })
  let phase = 0, status: any
  const closing: string[] = []
  for await (const part of (await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })).stream) {
    if (part.type === "text-end") status = part.providerMetadata?.kiro?.status
    if (part.type !== "reasoning-delta") continue
    if (part.delta.includes("output resumed")) closing.push(part.delta)
    if (phase === 0 && part.delta.includes("logged ModelOverloaded")) {
      phase = 1
      h.processes[0]!.notify("session/update", { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "first" } } })
      writeFileSync(join(h.cwd, "kiro.log"), "")
      if (windows === 1) { clearTimeout(timer); h.processes[0]!.reply(id, { stopReason: "end_turn" }) }
    } else if (windows === 2 && phase === 1 && part.delta.includes("still waiting")) {
      phase = 2
      h.processes[0]!.notify("session/update", { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "second" } } })
      clearTimeout(timer); h.processes[0]!.reply(id, { stopReason: "end_turn" })
    }
  }
  expect(phase).toBe(windows)
  expect(status?.reason).toBe("ModelOverloaded")
  expect(status?.hint).toContain("ERROR ModelOverloadedError retrying")
  expect(status?.hint).not.toContain("\x1b")
  if (windows === 2) expect(closing.at(-1)).not.toContain("ModelOverloaded")
  expect(h.client.getStallLog()).toEqual({ path: join(h.cwd, "kiro.log"), format: "jsonl" })
})

for (const kind of ["agent_message_chunk", "agent_thought_chunk", undefined] as const)
  test(`a crash after a stall notice ${kind ? `behind a partial ${kind} ends the turn` : "without any output repeats the prompt"}`, async () => {
    const h = v3Harness()
    cleanups.push(() => h.dispose())
    let prompts = 0, crashed = false
    h.handle((message, process) => {
      if (message.method !== "session/prompt") return
      const say = (sessionUpdate: string, text: string) =>
        process.notify("session/update", { sessionId: message.params.sessionId, update: { sessionUpdate, content: { text } } })
      if (++prompts === 1) { if (kind) say(kind, "partial"); return true }
      say("agent_message_chunk", "answer")
    })
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 30 } }), parts: any[] = []
    for await (const part of (await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })).stream) {
      parts.push(part)
      const partial = !kind || parts.some(part => part.delta === "partial")
      if (crashed || !partial || part.type !== "reasoning-delta" || !part.delta.startsWith("Kiro: ")) continue
      crashed = true
      while (!prompts) await Bun.sleep(1)
      h.processes[0]!.exit(1)
    }
    expect(crashed).toBe(true)
    expect(prompts).toBe(kind ? 1 : 2)
    expect(parts.some(part => part.type === "error")).toBe(!!kind)
  })

import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { readStallHintDetail, STALL_HINT_MAX_CHARS } from "../src/kiro-log-hint"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Engine } from "../src/kiro-engine"
import { v3Harness } from "./v3-fixtures"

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
  const text = [
    line(since - 1, "ERROR", "stale failure"),
    line(since, "ERROR", "first failure"),
    line(since + 1, "error", "\x1b[31mModelOverloadedError\x1b[0m\n retrying\x00\x07"),
    line(since + 2, "WARN", "later warning"), "malformed", "null",
    JSON.stringify({ timestamp: "invalid", level: "ERROR", message: "invalid date" }),
  ].join("\n") + "\n"
  const path = logFile(text)
  const detail = await readStallHintDetail(since, path, "jsonl")
  expect(detail).toEqual({ hint: `${new Date(since + 1).toISOString()} ERROR ModelOverloadedError retrying`, reason: "ModelOverloaded" })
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
  const path = logFile([
    line(since - 1, "ERROR", "too old"), line(since, "INFO", "not an error"),
    JSON.stringify({ timestamp: "2026-12-10T12:00:00.000Z trailing", level: "ERROR", message: "bad timestamp" }),
    JSON.stringify({ timestamp: new Date(since).toISOString(), level: "ERROR", message: { error: "not text" } }),
    "[ERROR] no timestamp", "{}",
  ].join("\n"))
  expect(await readStallHintDetail(since, path, "jsonl")).toBeUndefined()
  expect(await readStallHintDetail(since, `${path}.missing`, "jsonl")).toBeUndefined()
})

test("v3 derives the full reason before truncating its bounded display hint", async () => {
  const message = "x".repeat(200) + " kind: ModelOverloadedError"
  const path = logFile(line(since, "ERROR", message))
  const detail = await readStallHintDetail(since, path, "jsonl")
  expect(detail?.hint).toHaveLength(STALL_HINT_MAX_CHARS)
  expect(detail?.hint.endsWith("...")).toBe(true)
  expect(detail?.reason).toBe("ModelOverloaded")
})

test("v3 log reads stay within the bounded tail and reject a partial first record", async () => {
  const path = logFile(line(since, "ERROR", "outside the tail") + "\n" + line(since, "ERROR", "x".repeat(70_000)))
  expect(await readStallHintDetail(since, path, "jsonl")).toBeUndefined()
  writeFileSync(path, line(since, "ERROR", "x".repeat(70_000)) + "\n" + line(since + 1, "ERROR", "inside the tail"))
  expect((await readStallHintDetail(since, path, "jsonl"))?.hint).toContain("inside the tail")
})

test("v3 uses only an advertised absolute log directory", () => {
  expect(v3Engine.stallLog()).toBeUndefined()
  expect(v3Engine.stallLog("relative/logs")).toBeUndefined()
  expect(v3Engine.stallLog(tmpdir())).toEqual({ path: join(tmpdir(), "kiro.log"), format: "jsonl" })
})

test("v3 watchdog reads the initialized process log and attaches the sanitized hint", async () => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  let promptId = -1
  let sessionId = ""
  let timer: ReturnType<typeof setTimeout> | undefined
  cleanups.push(() => clearTimeout(timer))
  h.handle((m, p) => {
    if (m.method === "initialize") {
      p.reply(m.id, { protocolVersion: 1, agentCapabilities: { _meta: { kiro: { logging: {
        logDir: h.cwd, channels: [{ name: "kiro", filePath: join(h.cwd, "kiro.log") }],
      } } } } })
      return true
    }
    if (m.method === "session/prompt") {
      promptId = m.id
      sessionId = m.params.sessionId
      writeFileSync(join(h.cwd, "kiro.log"), line(Date.now(), "ERROR", "\x1b[31mModelOverloadedError\x1b[0m\n retrying"))
      timer = setTimeout(() => p.reply(promptId, { stopReason: "end_turn" }), 2000)
      return true
    }
  })
  const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, stall: { afterMs: 10 } })
  const result = await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })
  let resumed = false
  let status: any
  for await (const part of result.stream) {
    if (!resumed && part.type === "reasoning-delta" && part.delta.includes("ModelOverloaded")) {
      resumed = true
      clearTimeout(timer)
      h.processes[0]!.notify("session/update", { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } } })
      h.processes[0]!.reply(promptId, { stopReason: "end_turn" })
    }
    if (part.type === "text-end") status = part.providerMetadata?.kiro?.status
  }
  expect(resumed).toBe(true)
  expect(status?.reason).toBe("ModelOverloaded")
  expect(status?.hint).toContain("ERROR ModelOverloadedError retrying")
  expect(status?.hint).not.toContain("\x1b")
  expect(h.client.getStallLog()).toEqual({ path: join(h.cwd, "kiro.log"), format: "jsonl" })
})

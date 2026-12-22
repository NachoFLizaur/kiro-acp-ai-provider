import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { KiroACPFrameError } from "../src/acp-errors"
import { ACP_MAX_FRAME_BYTES } from "../src/acp-frame-reader"
import { KiroV2CompatibilityError } from "../src/engine-startup"
import { KiroV3CompatibilityError } from "../src/kiro-engine"
import { assertReplayProtectedSize, boundReplay, replayWindowChars } from "../src/replay-budget"

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8")
const section = (heading: string): string => readme.split(`\n${heading}\n`)[1]?.split(/\n##? /)[0] ?? ""
const reason = (error: { data?: unknown }): string => (error.data as { reason: string }).reason
const mebibytes = (bytes: number): string => `${bytes / 1024 / 1024} MiB`

test("the README names the reason of every engine refusal", () => {
  const engines = section("## Engines")
  expect(engines).toContain(`"${reason(new KiroV3CompatibilityError("cause"))}"`)
  expect(engines).toContain(`"${reason(new KiroV2CompatibilityError("cause"))}"`)
  for (const text of ['"engines-unavailable"', "`data.v3Cause`", "`data.v2Cause`"]) expect(engines).toContain(text)
})

test("the README says what v2 with an agent reads and removes in the workspace", () => {
  const isolation = section("## Engines").split("### v2 isolation")[1]!
  expect(isolation).toContain("only to check that no mode Kiro lists comes from them")
  expect(isolation).toContain("only profiles that earlier SDK versions generated there, older than seven days and not in use")
  expect(isolation).toContain("The provider writes nothing new there")
})

test("the README explains how unlisted model ids are refused on each engine", () => {
  const models = section("## Models")
  const refusal = models.split("\n\n").find(paragraph => paragraph.includes('"unknown-model"')) ?? ""
  expect(refusal).toContain("listModels()")
  expect(refusal).toMatch(/v3 refuses any other id before the prompt/)
  expect(refusal).toMatch(/list is not ready in time[^.]*`"model-options-unavailable"`/)
  expect(refusal).toMatch(/v3 only[^.]*`"model-not-confirmed"`/)
  expect(refusal).toMatch(/v2 checks the id only when Kiro sends a list/)
})

test("the README states the size limits and what happens beyond them", () => {
  const limits = section("## Known Limitations").split("\n").find(line => line.startsWith("- **Size limits**")) ?? ""
  expect(limits).toContain(`One message from Kiro can be up to ${mebibytes(ACP_MAX_FRAME_BYTES)}`)
  expect(limits).toContain("every session")
  expect(limits).toContain(`\`${new KiroACPFrameError(ACP_MAX_FRAME_BYTES).reason}\``)
  expect(limits).toMatch(/16 MiB of unread output or 256 MiB of unread tool payloads.*`data\.reason === "stream-output-overflow"`/)
  const paging = section("## Tools").split("### Large v3 tool results")[1]!
  expect(paging).toContain("over 10 MiB")
  expect(paging).toContain("the oldest results are dropped first")
})

test("the README states the replay budget and its refusal reasons", () => {
  const caught = (action: () => unknown): string => {
    try { action() } catch (error) { return reason(error as { data?: unknown }) }
    throw new Error("Expected a refusal")
  }
  const history = [{ index: 0, end: 0, parts: [{ head: "user: ", body: "x".repeat(100) }], protected: false }]
  const base = boundReplay(undefined, "query", [], {})
  const sessions = section("## Session Management")
  expect(replayWindowChars({ contextWindow: 1 })).toBe(4)
  expect(sessions).toContain("four characters per token")
  expect(sessions).toContain(`${replayWindowChars({}).toLocaleString("en-US")} characters`)
  expect(sessions).toContain(`"${caught(() => assertReplayProtectedSize("oversized", { contextWindow: 1 }))}"`)
  expect(sessions).toContain(`"${caught(() => boundReplay(undefined, "query", history, { contextWindow: base.length }))}"`)
})

test("compact and clear are documented per engine with their busy refusals", () => {
  const history = section("## Session Management").split("### Compact and clear")[1]!.split("\n### ")[0]!
  expect(history).toContain("v2 forwards Kiro's own command")
  expect(history).toContain("a successful reply alone does not cause that")
  expect(history.match(/`data\.reason === "session-busy"`/g)).toHaveLength(2)
  expect(history).toContain("On v2, clear is Kiro's own command and the SDK creates no replacement")
  const security = readFileSync(new URL("../SECURITY.md", import.meta.url), "utf8")
  expect(security).toContain("On v3, clear creates an empty replacement")
})

test("the README documents tool errors and the optional cancellation hook", () => {
  const tools = section("## Tools")
  for (const type of ["error-text", "error-json", "execution-denied"]) expect(tools).toContain(`\`${type}\``)
  expect(tools).toContain("reaches Kiro as a tool error")
  expect(readme).toContain("kiro.onToolCallCancelled?.(")
  expect(readme).not.toContain("kiro.onToolCallCancelled(")
})

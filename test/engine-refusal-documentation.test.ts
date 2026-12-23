import { expect, test } from "bun:test"
import { readFileSync, readdirSync } from "node:fs"
import { KiroACPFrameError } from "../src/acp-errors"
import { ACP_MAX_FRAME_BYTES } from "../src/acp-frame-reader"
import { KiroV2CompatibilityError } from "../src/engine-startup"
import { KiroV3CompatibilityError } from "../src/kiro-engine"
import { assertReplayProtectedSize, boundReplay, replayWindowChars } from "../src/replay-budget"
import { TOOL_ANNOUNCEMENT_LIMITS } from "../src/tool-announcements"

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8")
const section = (heading: string): string => readme.split(`\n${heading}\n`)[1]?.split(/\n##? /)[0] ?? ""
const reason = (error: { data?: unknown }): string => (error.data as { reason: string }).reason
const mebibytes = (bytes: number): string => `${bytes / 1024 / 1024} MiB`
const source = (name: string): string => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8")
const constant = (text: string, name: string): number => {
  const value = text.match(new RegExp(`const ${name} = ([\\d_ *]+)`))?.[1]
  if (!value) throw new Error(`${name} not found`)
  return value.split("*").reduce((product, factor) => product * Number(factor.replaceAll("_", "")), 1)
}

test("the README names the reason of every engine refusal", () => {
  const engines = section("## Engines")
  expect(engines).toContain(`"${reason(new KiroV3CompatibilityError("cause"))}"`)
  expect(engines).toContain(`"${reason(new KiroV2CompatibilityError("cause"))}"`)
  for (const text of ['"engines-unavailable"', "`data.v3Cause`", "`data.v2Cause`"]) expect(engines).toContain(text)
})

test("the README names every reason the source attaches to an error", () => {
  const names = readdirSync(new URL("../src/", import.meta.url)).filter(name => name.endsWith(".ts"))
  const reasons = new Set(names.flatMap(name => [...source(name).matchAll(/\breason: "([a-z\d]+(?:-[a-z\d]+)+)"/g)].map(match => match[1]!)))
  expect(reasons.size).toBeGreaterThan(10)
  expect([...reasons].filter(value => !readme.includes(`"${value}"`))).toEqual([])
  expect(readme).toContain('"agent-mode-not-confirmed/<cause>"')
})

test("the README gives the longest time a shutdown can take", () => {
  const client = source("acp-client.ts")
  const signals = 2 * constant(client, "PROCESS_CLOSE_TIMEOUT_MS")
  const one = constant(client, "STOP_CLOSE_TIMEOUT_MS") + constant(client, "STOP_TIMEOUT_MS") + signals
  expect(section("## Provider Methods")).toContain(`about 10 s on v3, ${one / 1000} s if it hangs`)
  expect(section("## Provider Methods")).toContain("`shutdown()` is final")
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
  expect(refusal).toMatch(/does not confirm gives\s+`"model-not-confirmed"`/)
  expect(refusal).toMatch(/v2 checks the id only when Kiro sends a list/)
})

test("the README states the size limits and what happens beyond them", () => {
  const limits = section("## Known Limitations").split("\n").find(line => line.startsWith("- **Size limits**")) ?? ""
  expect(limits).toContain(`One message from Kiro can be up to ${mebibytes(ACP_MAX_FRAME_BYTES)}`)
  expect(limits).toContain("every session")
  expect(limits).toContain(`\`${new KiroACPFrameError(ACP_MAX_FRAME_BYTES).reason}\``)
  expect(limits).toMatch(/16 MiB of unread output or 256 MiB of unread tool payloads.*`data\.reason === "stream-output-overflow"`/)
  const router = source("lane-router.ts")
  expect(limits).toContain(`${mebibytes(constant(router, "MAX_PENDING_ARGUMENT_BYTES"))} of arguments per session`)
  expect(limits).toContain(`${mebibytes(constant(router, "MAX_SERVER_ARGUMENT_BYTES"))} per client`)
  expect(limits).toContain(`${TOOL_ANNOUNCEMENT_LIMITS.count.toLocaleString("en-US")} unfinished tool calls`)
  expect(limits).toContain(`${mebibytes(TOOL_ANNOUNCEMENT_LIMITS.bytes)} of arguments in total`)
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

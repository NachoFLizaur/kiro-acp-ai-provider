import { expect, test } from "bun:test"
import { cases } from "../scripts/live/cases"
import { Harness } from "../scripts/live/harness"

const id = "a".repeat(32), reader = `read_tool_result_${"b".repeat(16)}`, marker = "END-token"
const footer = (page: number, result = id) => `\n\n[Tool result page ${page}/5; id="${result}". End of stored result.]`

type Call = { id: string; name: string; input?: any; text?: string; status?: string; wrapped?: boolean; server?: string }
const large = (extra: Partial<Call> = {}): Call => ({ id: "l", name: "large", text: `archive record${footer(1)}`, ...extra })
const later = (extra: Partial<Call> = {}): Call => ({ id: "r", name: reader, input: { id, page: 5 }, text: `END_MARKER=${marker}${footer(5)}`, ...extra })

function fixture(calls: Call[], engine = "v3") {
  const client: any = { sessionMcpEntries: new Map([["s", [{ name: "ours" }]]]) }
  const updates = calls.flatMap(call => {
    const server = call.server ?? "ours", toolId = `tool::${server}::${call.name}`
    const update = {
      toolCallId: call.id,
      title: call.wrapped ? "Tool Call" : `@${server}/${call.name}`,
      rawInput: call.wrapped ? { tool_id: toolId, arguments: call.input ?? {} } : call.input ?? {}
    }
    const content = call.text === undefined ? {} : { content: [{ type: "content", content: { type: "text", text: call.text } }] }
    return [{ ...update, sessionUpdate: "tool_call", status: "pending" }, { ...update, ...content, sessionUpdate: "tool_call_update", status: call.status ?? "completed" }]
  })
  const h: any = {
    updates: updates.map(update => ({ client, sessionId: "s", update })),
    violations: [],
    tokens: { large: marker },
    approvals: calls.map(call => ({ client, sessionId: "s", callId: call.id, server: call.server ?? "ours" })),
    permissionAsks: calls.map(call => ({ client, sessionId: "s", callId: call.id })),
    engine: () => engine,
    promptedSession: () => "s",
    conversation: () => ({ provider: { getClient: () => client } }),
    step: async () => ({ calls: [{ toolName: "large" }] }),
    turn: async () => ({ text: `The value is ${marker}` }),
    parallelDetail: Harness.prototype.parallelDetail
  }
  return h
}
const run = (h: any) => cases.find(c => c.name === "large-result")!.run(h)

for (const wrapped of [false, true])
  test(`large-result accepts an observed later page: wrapped=${wrapped}`, async () => {
    const detail = await run(fixture([large({ wrapped }), later({ wrapped })]))
    expect(detail).toContain("page 5")
    expect(detail).not.toContain("not visible")
    expect(detail).not.toContain(marker)
  })

for (const wrapped of [false, true])
  test(`large-result names a reader page whose text is not visible: wrapped=${wrapped}`, async () => {
    const detail = await run(fixture([large({ wrapped }), later({ wrapped, text: undefined })]))
    expect(detail).toContain("page 5")
    expect(detail).toContain("not visible")
  })

for (const [name, calls] of [
  ["the full result was delivered unpaged", [large({ text: `archive record\nEND_MARKER=${marker}` })]],
  ["the first page already held the marker", [large({ text: `END_MARKER=${marker}${footer(1)}` }), later()]],
  ["the first response was not visible", [large({ text: undefined }), later()]],
  ["no reader was called", [large()]],
  ["the later-page call failed", [large(), later({ status: "failed", text: "Unknown or expired tool result" })]],
  ["the later-page call returned an error text", [large(), later({ text: "Invalid tool result page" })]],
  ["the reader asked for another result", [large(), later({ input: { id: "c".repeat(32), page: 5 }, text: `END_MARKER=${marker}${footer(5, "c".repeat(32))}` })]],
  ["an unseen page belongs to another result", [large(), later({ input: { id: "c".repeat(32), page: 5 }, text: undefined })]],
  ["only the first page was read again", [large(), later({ input: { id, page: 1 }, text: `archive record${footer(1)}` })]],
  ["the later page has no marker", [large(), later({ text: `archive record${footer(5)}` })]],
  ["the reader ran before the result", [later(), large()]],
  ["a foreign bridge served the page", [large(), later({ server: "foreign" })]]
] as const)
  test(`large-result refuses a correct answer when ${name}`, async () => {
    await expect(run(fixture([...calls]))).rejects.toThrow()
  })

test("large-result on v2 reports the missing reader instead of paging", async () => {
  expect(await run(fixture([large({ text: undefined })], "v2"))).toBe("v2 has no paging reader and none was used")
  await expect(run(fixture([large({ text: undefined }), later()], "v2"))).rejects.toThrow("v2")
})

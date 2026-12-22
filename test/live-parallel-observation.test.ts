import { expect, test } from "bun:test"
import { cases } from "../scripts/live/cases"
import { Harness } from "../scripts/live/harness"

function fixture(overlap = false, together = false, wrapped = false) {
  const client: any = { sessionMcpEntries: new Map([["s", [{ name: "ours" }]]]) }, conversation: any = { provider: { getClient: () => client } }
  const frame = (id: string, name: string, status: string) => ({
    client,
    sessionId: "s",
    update: {
      sessionUpdate: status === "pending" ? "tool_call" : "tool_call_update",
      toolCallId: id,
      title: wrapped && name === "beta" ? "Tool Call" : `@ours/${name}`,
      status,
      rawInput: wrapped && name === "beta" ? { tool_id: "tool::ours::beta" } : {}
    }
  })
  const updates = overlap
    ? [frame("a", "alpha", "pending"), frame("b", "beta", "pending"), frame("a", "alpha", "completed"), frame("b", "beta", "completed")]
    : [frame("a", "alpha", "pending"), frame("a", "alpha", "completed"), frame("b", "beta", "pending"), frame("b", "beta", "completed")]
  const h: any = {
    updates,
    violations: [],
    tokens: { alpha: "ALPHA", beta: "BETA" },
    approvals: ["a", "b"].map(callId => ({ client, sessionId: "s", callId, server: "ours" })),
    permissionAsks: ["a", "b"].map(callId => ({ client, sessionId: "s", callId })),
    promptedSession: () => "s",
    parallelDetail: Harness.prototype.parallelDetail
  }
  const baseline: any = { conversation, result: { text: "ALPHA BETA" }, together, prompts: 1 }
  h.getBaseline = async () => baseline
  return { h, baseline, client }
}

for (const [overlap, together, wrapped] of [
  [false, false, false],
  [true, true, false],
  [true, false, false],
  [false, true, false],
  [false, false, true]
] as const)
  test(`parallel records scheduling without asserting it: ${overlap}/${together}/${wrapped}`, async () => {
    const f = fixture(overlap, together, wrapped), detail = await cases.find(c => c.name === "parallel")!.run(f.h)
    expect(detail).toContain(`overlapped=${overlap}`)
    expect(detail).toContain(`sameHostStep=${together}`)
    expect(detail).toContain(`wrappedCalls=${wrapped ? 1 : 0}`)
  })

for (const kind of ["missing-approval", "repeated-approval", "repeated-ask", "foreign", "builtin", "extra-prompt", "lost-result"] as const)
  test(`parallel refuses unsafe completed trace: ${kind}`, async () => {
    const f = fixture(false, false, true)
    if (kind === "missing-approval") f.h.approvals.pop()
    if (kind === "repeated-approval") f.h.approvals.push(f.h.approvals[1])
    if (kind === "repeated-ask") f.h.permissionAsks.push(f.h.permissionAsks[1])
    if (kind === "foreign") for (const frame of f.h.updates.slice(2)) frame.update.rawInput.tool_id = "tool::foreign::beta"
    if (kind === "builtin") f.h.updates[0].update.title = "fs_read"
    if (kind === "extra-prompt") f.baseline.prompts = 2
    if (kind === "lost-result") f.baseline.result.text = "ALPHA"
    await expect(cases.find(c => c.name === "parallel")!.run(f.h)).rejects.toThrow()
  })

test("shared baseline records split delivery instead of asserting parallelism", async () => {
  const h: any = {
    ended: () => false,
    report: { prompts: 0 },
    tokens: { alpha: "ALPHA", beta: "BETA" },
    conversation: () => ({}),
    step: async () => {
      h.report.prompts++; return { calls: [{ toolName: "alpha" }] }
    },
    turn: async () => ({ text: "ALPHA BETA" })
  }
  const result = await Harness.prototype.getBaseline.call(h)
  expect(result.together).toBe(false); expect(result.prompts).toBe(1)
})

test("an approved own Tool Call wrapper need not have a separate announcement", async () => {
  const f = fixture(false, false, true)
  f.h.updates.splice(2, 1)
  const detail = await cases.find(c => c.name === "parallel")!.run(f.h)
  expect(detail).toContain("wrappedCalls=1")
  expect(detail).toContain("overlapped=unknown")
})

for (const refused of [true, false])
  test(`an unapproved failed Tool Call passes only as Kiro's unloaded-schema refusal: ${refused}`, async () => {
    const f = fixture(false, false, true), text = refused ? 'Tool "tool::ours::beta" has not been loaded yet. Load the schema first.' : "Tool failed"
    const update = { toolCallId: "early", title: "Tool Call", rawInput: { tool_id: "tool::ours::beta", arguments: {} } }
    f.h.updates.unshift(
      { client: f.client, sessionId: "s", update: { ...update, sessionUpdate: "tool_call", status: "in_progress" } },
      { client: f.client, sessionId: "s", update: { ...update, sessionUpdate: "tool_call_update", status: "failed", content: [{ type: "content", content: { type: "text", text } }] } }
    )
    const result = cases.find(c => c.name === "parallel")!.run(f.h)
    if (refused) expect(await result).toContain("wrappedCalls=1")
    else await expect(result).rejects.toThrow("one-time approval")
  })

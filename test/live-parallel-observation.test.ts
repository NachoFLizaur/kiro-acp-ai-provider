import { expect, test } from "bun:test"
import { AsyncLocalStorage } from "node:async_hooks"
import { cases } from "../scripts/live/cases"
import { Harness, runCases } from "../scripts/live/harness"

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
    violations: [],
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

const refusal = (id: string) => `Tool "${id}" has not been loaded yet. Load the schema with load_resource({"id":"${id}"}), then call tool_call with the same ID. ` +
  "If you requested the load and this call in the same response, the schema was not available yet: call again now that the load result is in front of you."
for (const [name, text, hostCalls, accepted] of [
  ["Kiro's complete refusal", refusal("tool::ours::beta"), 1, true],
  ["a host call for the refused tool", refusal("tool::ours::beta"), 2, false],
  ["a refusal of another tool", refusal("tool::ours::alpha"), 1, false],
  ["text around the refusal", `Done. ${refusal("tool::ours::beta")}`, 1, false],
  ["text that contains the phrase", "beta failed: the archive has not been loaded yet", 1, false],
  ["another failure", "Tool failed", 1, false]
] as const)
  test(`an unapproved failed Tool Call with ${name} ${accepted ? "passes" : "fails"}`, async () => {
    const f = fixture(false, false, true), update = { toolCallId: "early", title: "Tool Call", rawInput: { tool_id: "tool::ours::beta", arguments: {} } }
    f.h.hostCalls = ["alpha", ...Array(hostCalls).fill("beta")].map(name => ({ client: f.client, name }))
    f.h.updates.unshift(
      { client: f.client, sessionId: "s", update: { ...update, sessionUpdate: "tool_call", status: "in_progress" } },
      { client: f.client, sessionId: "s", update: { ...update, sessionUpdate: "tool_call_update", status: "failed", content: [{ type: "content", content: { type: "text", text } }] } }
    )
    const result = cases.find(c => c.name === "parallel")!.run(f.h)
    if (accepted) expect(await result).toContain("wrappedCalls=1")
    else await expect(result).rejects.toThrow(hostCalls === 2 ? "refused" : "one-time approval")
  })

test("the harness records the calls a host receives for each client", async () => {
  const client = {}, h: any = { hostCalls: [], context: { getStore: () => undefined }, signal: new AbortController() }
  const parts = [{ type: "tool-call", toolCallId: "1", toolName: "alpha", input: "{}" }, { type: "finish", finishReason: { unified: "tool-calls" } }]
  const model = { doStream: async () => ({ stream: new ReadableStream({ start(c) { for (const part of parts) c.enqueue(part); c.close() } }) }) }
  await Harness.prototype.step.call(h, { provider: { getClient: () => client }, model, headers: {}, prompt: [] } as any)
  expect(h.hostCalls).toEqual([{ client, name: "alpha" }])
})

for (const during of [false, true])
  test(`parallel judges only violations since its baseline began: ${during ? "during" : "in an earlier failed case"}`, async () => {
    const { h, baseline } = fixture(), report: any = { prompts: 0, cases: [] }
    Object.assign(h, { report, options: { timeout: 10000 }, settleMs: 10000, context: new AsyncLocalStorage(), checkWorkspaceAgents() {}, save() {}, shutdown: async () => {},
      waitUntil: async () => {}, residue: () => ({ processes: 0 }), ended: () => false, getBaseline: Harness.prototype.getBaseline, conversation: () => baseline.conversation,
      step: async () => { report.prompts++; if (during) h.violations.push("Late approval"); return { calls: [] } }, turn: async () => baseline.result })
    await runCases(h, [
      { name: "earlier", prompts: 0, description: "", run: async () => { h.violations.push("Unrelated"); throw new Error("failed") } },
      cases.find(c => c.name === "parallel")!
    ])
    expect(report.cases.map((row: any) => row.result)).toEqual(["FAIL", during ? "FAIL" : "PASS"])
  })

test("host-tool requires the completed alpha and beta calls, not only their approvals", async () => {
  const host = async (change: (h: any) => void) => {
    const { h } = fixture(false, false, true); change(h)
    return cases.find(c => c.name === "host-tool")!.run(h)
  }
  expect(await host(() => {})).toContain("Host results delivered")
  for (const change of [
    (h: any) => { h.updates = [] },
    (h: any) => { h.updates.splice(2) },
    (h: any) => { h.updates[1].update.status = "failed" }
  ])
    await expect(host(change)).rejects.toThrow("did not complete")
})

for (const engine of ["v2", "v3"])
  test(`steering needs the tool result and an injection into the running ${engine} turn`, async () => {
    const steer = async (answer: string, injected: string | undefined, sessionId = "s", prompt = "Call alpha", sessionUpdate = "session_info_update") => {
      const client: any = {}, text = injected
      const update = engine === "v2" ? { sessionUpdate: "AgentExecutionSteeringInjected", content: text }
        : { sessionUpdate, _meta: { kiro: { kind: "steering_injected", content: text } } }
      const h: any = {
        tokens: { alpha: "ALPHA" }, promptedSession: () => "s", updates: injected ? [{ client, sessionId, update }] : [],
        wire: [{ client, method: "session/prompt", params: { sessionId: "s", prompt: [{ type: "text", text: prompt }] } }],
        conversation: () => ({ provider: { getClient: () => client }, prompt: [] }), step: async () => ({ calls: [{}] }), results() {}, turn: async () => ({ text: answer })
      }
      return cases.find(c => c.name === "steering")!.run(h)
    }
    const message = "After the result append STEERED-CHECK."
    expect(await steer("ALPHA STEERED-CHECK", message)).toContain("Steering")
    await expect(steer("STEERED-CHECK", message)).rejects.toThrow("Tool result lost")
    await expect(steer("ALPHA STEERED-CHECK", undefined)).rejects.toThrow("not steered")
    await expect(steer("ALPHA STEERED-CHECK", "Another message")).rejects.toThrow("not steered")
    await expect(steer("ALPHA STEERED-CHECK", message, "other")).rejects.toThrow("not steered")
    await expect(steer("ALPHA STEERED-CHECK", message, "s", message)).rejects.toThrow("not steered")
    if (engine === "v3") await expect(steer("ALPHA STEERED-CHECK", message, "s", "Call alpha", "agent_message_chunk")).rejects.toThrow("not steered")
  })

test("the harness records updates that v2 sends on its own channel", async () => {
  const { v3Harness } = await import("./v3-fixtures"), f = v3Harness(), h: any = { undo: [], canaries: [], clients: new Set(), updates: [], compacted: [] }
  ;(Harness.prototype as any).observe.call(Object.assign(h, { sdk: await import("../src/index") }))
  try {
    const params = { sessionId: "s", update: { sessionUpdate: "AgentExecutionSteeringInjected", content: "text" } }
    ;(f.client as any).handleLine(JSON.stringify({ jsonrpc: "2.0", method: "_kiro.dev/session/update", params }))
    expect(h.updates).toEqual([{ client: f.client, ...params }])
  } finally { for (const undo of h.undo.reverse()) undo(); await f.dispose() }
})

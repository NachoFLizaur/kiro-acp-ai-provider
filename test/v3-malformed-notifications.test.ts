import { expect, spyOn, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

const shapes: Array<{ name: string; method?: string; body: Record<string, unknown>; failed: boolean }> = [
  { name: "exact null config member", body: { update: { sessionUpdate: "config_option_update", configOptions: [null] } }, failed: true },
  ...[null, 1, {}, [false], [{ id: "mode", currentValue: {} }], [{ id: "model", currentValue: "model", options: [null] }]].map(configOptions => ({ name: `config ${JSON.stringify(configOptions)}`, body: { update: { sessionUpdate: "config_option_update", configOptions } }, failed: true })),
  ...[null, 1, {}, [], ""].map(currentModeId => ({ name: `mode ${JSON.stringify(currentModeId)}`, body: { update: { sessionUpdate: "current_mode_update", currentModeId } }, failed: true })),
  { name: "mode without value", body: { update: { sessionUpdate: "current_mode_update" } }, failed: true },
  ...[null, 1, {}, [null], [{ tag: 1 }]].map(tags => ({ name: `tools ${JSON.stringify(tags)}`, method: "_kiro/tools/didChange", body: { tags }, failed: true })),
  ...["context_usage", "session_usage", "turn_completion"].map(kind => ({ name: `info ${kind}`, body: { update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind, contextUsage: [], usagePercentage: {}, breakdown: [null, false, [], { tokens: 1, percent: 0 }], credits: [null, 1, []], promptTurnSummaries: [null, false, []] } } } }, failed: false })),
  ...[null, [], 1, { kiro: [null] }].map(meta => ({ name: `info meta ${JSON.stringify(meta)}`, body: { update: { sessionUpdate: "session_info_update", _meta: meta } }, failed: false })),
  ...[null, {}, [null], [{ name: {}, status: [] }]].map(servers => ({ name: `status ${JSON.stringify(servers)}`, method: "_kiro/mcp/status", body: { servers }, failed: true })),
]

for (const shape of shapes) test(`v3 stdout contains malformed notification: ${shape.name}`, async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const a = await h.client.createSession(), b = await h.client.createSession()
    const line = JSON.stringify({ jsonrpc: "2.0", method: shape.method ?? "session/update", params: { sessionId: a.sessionId, ...shape.body } }) + "\n"
    expect(() => h.processes[0]!.stdout.write(line)).not.toThrow()
    if (shape.failed) await expect(h.client.prompt({ sessionId: a.sessionId, prompt: [], onUpdate() {} })).rejects.toMatchObject({ data: { reason: "agent-mode-not-confirmed" } })
    else await expect(h.client.prompt({ sessionId: a.sessionId, prompt: [], onUpdate() {} })).resolves.toEqual({ stopReason: "end_turn" })
    await expect(h.client.prompt({ sessionId: b.sessionId, prompt: [], onUpdate() {} })).resolves.toEqual({ stopReason: "end_turn" })
  } finally { await h.dispose() }
})

test("v3 transport contains an unexpected notification dispatch exception and fails only its session", async () => {
  const h = v3Harness()
  const previous = process.env.KIRO_ACP_DEBUG_FILE
  const debug = join(h.cwd, "notifications.jsonl")
  process.env.KIRO_ACP_DEBUG_FILE = debug
  try {
    await h.client.start()
    const a = await h.client.createSession(), b = await h.client.createSession()
    const dispatch = spyOn(h.client as any, "handleNotification").mockImplementationOnce(() => { throw new TypeError("dispatch failure") })
    try {
      expect(() => h.processes[0]!.notify("session/update", { sessionId: a.sessionId, update: { sessionUpdate: "config_option_update", configOptions: v3ConfigOptions() } })).not.toThrow()
    } finally { dispatch.mockRestore() }
    await expect(h.client.prompt({ sessionId: a.sessionId, prompt: [], onUpdate() {} })).rejects.toMatchObject({ data: { reason: "agent-mode-not-confirmed" } })
    await expect(h.client.prompt({ sessionId: b.sessionId, prompt: [], onUpdate() {} })).resolves.toEqual({ stopReason: "end_turn" })
    expect(readFileSync(debug, "utf8")).toContain('"protocol":"invalid-notification"')
  } finally {
    if (previous === undefined) delete process.env.KIRO_ACP_DEBUG_FILE
    else process.env.KIRO_ACP_DEBUG_FILE = previous
    await h.dispose()
  }
})

test("malformed config stdout cancels an active prompt without poisoning another session", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const a = await h.client.createSession(), b = await h.client.createSession()
    h.handle(message => message.method === "session/prompt" && message.params.sessionId === a.sessionId)
    const pending = h.client.prompt({ sessionId: a.sessionId, prompt: [], onUpdate() {} }).catch(error => error)
    expect(() => h.processes[0]!.notify("session/update", { sessionId: a.sessionId, update: { sessionUpdate: "config_option_update", configOptions: [null] } })).not.toThrow()
    expect(await pending).toMatchObject({ data: { reason: "agent-mode-not-confirmed" } })
    expect(h.processes[0]!.messages.some(message => message.method === "session/cancel" && message.params.sessionId === a.sessionId)).toBe(true)
    await expect(h.client.prompt({ sessionId: b.sessionId, prompt: [], onUpdate() {} })).resolves.toEqual({ stopReason: "end_turn" })
  } finally { await h.dispose() }
})

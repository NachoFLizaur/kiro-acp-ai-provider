import { expect, spyOn, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { KiroModeError } from "../src/kiro-engine"
import { v3Harness } from "./v3-fixtures"
import { virtualTest } from "./v3-virtual-time"

const edits = [
  ["prompt", "changed"], ["tools", ["*"]], ["allowedTools", ["*"]], ["hooks", { onPrompt: "shell" }],
  ["resources", ["**"]], ["toolAliases", { edit: "shell" }], ["toolsSettings", { shell: {} }],
  ["permissions", { rules: [{ capability: "*", match: ["**"], effect: "allow" }] }],
] as const

for (const [key, value] of edits) for (const action of ["prompt", "approve"]) test(`a silent ${key} edit is refused at ${action} and replayed on a new session`, async () => {
  const h = v3Harness()
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  try {
    const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, stall: { afterMs: 0 } })
    const options = { headers: { "x-session-affinity": "closed-profile" }, tools: [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }] }
    const prompt: any[] = [{ role: "user", content: [{ type: "text", text: "Remember zebra42" }] }]
    for await (const _part of (await model.doStream({ ...options, prompt })).stream) {}
    const p = h.processes[0]!, old = p.messages.find(m => m.method === "session/prompt").params.sessionId
    const server = Reflect.get(h.client, "sessionMcpEntries").get(old)[0].name
    const path = join(h.cwd, ".kiro", "agents", `${h.client.getAgentName()}.json`)
    const expected = JSON.parse(readFileSync(path, "utf8"))
    writeFileSync(path, JSON.stringify({ ...expected, [key]: value }))
    if (action === "prompt") await expect(h.client.prompt({ sessionId: old, prompt: [], onUpdate() {} })).rejects.toBeInstanceOf(KiroModeError)
    else {
      p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 900, method: "session/request_permission", params: {
        sessionId: old, toolCall: { toolCallId: "call" }, options: [{ optionId: "accept", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }],
        _meta: { kiro: { mcpTool: { identity: { serverName: server } } } },
      } }) + "\n")
      expect(p.messages.find(m => m.id === 900)?.result?.outcome).toEqual({ outcome: "selected", optionId: "reject" })
    }
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(expected)
    expect(p.messages.filter(m => m.method === "session/prompt")).toHaveLength(1)
    prompt.push({ role: "assistant", content: [{ type: "text", text: "Remembered" }] }, { role: "user", content: [{ type: "text", text: "continue" }] })
    const continuing = model.doStream({ ...options, prompt })
    queueMicrotask(() => p.notify("_kiro/policy/changed", {}))
    for await (const part of (await continuing).stream) expect(part.type).not.toBe("error")
    const prompts = p.messages.filter(m => m.method === "session/prompt")
    expect(prompts).toHaveLength(2)
    expect(prompts[1].params.sessionId).not.toBe(old)
    expect(JSON.stringify(prompts[1].params.prompt)).toContain("zebra42")
  } finally { ready.mockRestore(); await h.dispose() }
})

test("only the observed migration permission shape and arbitrary upgrade metadata remain usable", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    const path = join(h.cwd, ".kiro", "agents", `${h.client.getAgentName()}.json`)
    const config = JSON.parse(readFileSync(path, "utf8"))
    writeFileSync(`${path}.bak`, JSON.stringify(config))
    writeFileSync(path, JSON.stringify({ ...config, kiroUpgrade: null,
      permissions: { rules: [{ capability: "fs_read", match: ["./**"], effect: "allow" }] } }))
    await h.client.prompt({ sessionId, prompt: [], onUpdate() {} })
    expect(h.client.sessionUsable(sessionId, "approve")).toBe(true)
    expect(JSON.parse(readFileSync(path, "utf8")).kiroUpgrade).toBeNull()
  } finally { await h.dispose() }
})

virtualTest("a creation started before profile repair cannot confirm its stale session", async () => {
  const h = v3Harness()
  let release = () => {}, attempts = 0
  h.handle((m, p) => {
    if (m.method !== "session/new" || ++attempts !== 1) return
    release = () => p.reply(m.id, { sessionId: "stale", modes: { currentModeId: h.client.getAgentName() } })
    return true
  })
  try {
    await h.client.start()
    const first = h.client.createSession()
    const path = join(h.cwd, ".kiro", "agents", `${h.client.getAgentName()}.json`)
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), prompt: "changed" }))
    const second = h.client.createSession()
    queueMicrotask(() => h.processes[0]!.notify("_kiro/policy/changed", {}))
    await second
    release()
    const replacement = await first
    expect(replacement.sessionId).not.toBe("stale")
    expect(h.client.getResidentSession("stale")).toBeUndefined()
    expect(attempts).toBe(3)
  } finally { release(); await h.dispose() }
})

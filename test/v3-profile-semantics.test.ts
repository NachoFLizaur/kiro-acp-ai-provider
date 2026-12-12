import { expect, spyOn, test } from "bun:test"
import { readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"
import { virtualTest } from "./v3-virtual-time"

const profile = (h: ReturnType<typeof v3Harness>) => join(h.cwd, ".kiro", "agents", `${h.client.getAgentName()}.json`)
const upgrade = (h: ReturnType<typeof v3Harness>, suffix: string) => {
  const path = profile(h), config = JSON.parse(readFileSync(path, "utf8"))
  renameSync(path, `${path}.${suffix}`)
  writeFileSync(path, JSON.stringify({ ...config, permissions: { rules: [{ capability: "fs_read", match: ["./**"], effect: "allow" }] },
    kiroUpgrade: { revision: 4, fingerprint: "sha256:managed", source: "sha256:source" } }, null, 4))
}

test("Kiro's managed profile rewrite during creation preserves confirmed admission", async () => {
  const h = v3Harness()
  h.handle((m, p) => {
    if (m.method !== "session/new") return
    upgrade(h, "bak")
    p.reply(m.id, { sessionId: "upgraded", modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions() })
    return true
  })
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    expect(h.client.sessionUsable(sessionId, "tool")).toBe(true)
    await h.client.prompt({ sessionId, prompt: [], onUpdate() {} })
    expect(JSON.parse(readFileSync(profile(h), "utf8")).kiroUpgrade.revision).toBe(4)
    expect(JSON.parse(readFileSync(profile(h), "utf8")).permissions.rules).toEqual([{ capability: "fs_read", match: ["./**"], effect: "allow" }])
  } finally { await h.dispose() }
})

for (const [key, value, boundary] of [
  ["name", "other", "new"], ["prompt", "changed", "load"], ["model", "other", "mode"],
  ["tools", ["*"], "new"], ["allowedTools", ["*"], "load"], ["includeMcpJson", true, "mode"], ["mcpServers", { foreign: {} }, "new"],
] as const) test(`owned ${key} changes are repaired at the ${boundary} boundary`, async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const a = await h.client.createSession(), b = await h.client.createSession()
    const expected = JSON.parse(readFileSync(profile(h), "utf8"))
    writeFileSync(profile(h), JSON.stringify({ ...expected, [key]: value }))
    h.handle((m, p) => {
      if (!["session/new", "session/load", "session/set_mode"].includes(m.method)) return
      expect(JSON.parse(readFileSync(profile(h), "utf8"))[key]).toEqual(expected[key])
      if (m.method === "session/set_mode") { p.reply(m.id, { currentModeId: h.client.getAgentName() }); return true }
      if (m.method === "session/load") { p.reply(m.id, { modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions() }); return true }
    })
    const preparing = (boundary === "mode" ? h.client.setMode(a.sessionId, h.client.getAgentName()!)
      : boundary === "load" ? h.client.loadSession("saved") : h.client.createSession()).catch(error => error)
    queueMicrotask(() => h.processes[0]!.notify("_kiro/policy/changed", {}))
    const result = await preparing
    if (boundary === "mode") expect(result).toBeInstanceOf(Error)
    expect(JSON.parse(readFileSync(profile(h), "utf8"))[key]).toEqual(expected[key])
    expect(h.client.sessionUsable(b.sessionId, "tool")).toBe(false)
    expect(h.client.sessionUsable(a.sessionId, "tool")).toBe(false)
  } finally { await h.dispose() }
})

test("sibling profile upgrades and policy notifications do not cancel a running turn", async () => {
  const h = v3Harness()
  let promptId = 0
  h.handle(m => { if (m.method === "session/prompt") { promptId = m.id; return true } })
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    const running = h.client.prompt({ sessionId, prompt: [], onUpdate() {} }).catch(error => error)
    upgrade(h, "bak.1")
    const upgraded = readFileSync(profile(h))
    renameSync(profile(h), `${profile(h)}.bak.2`)
    h.processes[0]!.notify("_kiro/policy/changed", { sessionId, status: "success" })
    expect(h.client.sessionUsable(sessionId, "tool")).toBe(true)
    writeFileSync(profile(h), upgraded)
    h.processes[0]!.reply(promptId, { stopReason: "end_turn" })
    expect(await running).toEqual({ stopReason: "end_turn" })
    expect(h.processes[0]!.messages.filter(m => m.method === "session/cancel")).toHaveLength(0)
  } finally { await h.dispose() }
})

virtualTest("an available mode releases the reload wait without reconfirming old sessions", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const old = await h.client.createSession()
    const config = JSON.parse(readFileSync(profile(h), "utf8"))
    writeFileSync(profile(h), JSON.stringify({ ...config, tools: ["*"] }))
    const start = Date.now()
    const creating = h.client.createSession()
    queueMicrotask(() => h.processes[0]!.notify("session/update", { sessionId: old.sessionId, update: {
      sessionUpdate: "config_option_update", configOptions: [{ id: "mode", currentValue: h.client.getAgentName(), options: [{ value: h.client.getAgentName() }] }, ...v3ConfigOptions()],
    } }))
    const fresh = await creating
    expect(Date.now() - start).toBeLessThan(100)
    expect(h.client.sessionUsable(old.sessionId, "tool")).toBe(false)
    expect(h.client.sessionUsable(fresh.sessionId, "tool")).toBe(true)
  } finally { await h.dispose() }
})

test("builtin tool signals abandon an edited profile's session and replay after reload", async () => {
  const h = v3Harness()
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, stall: { afterMs: 0 } })
    const options = { headers: { "x-session-affinity": "semantic" }, tools: [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }] }
    const prompt: any[] = [{ role: "user", content: [{ type: "text", text: "Remember zebra42" }] }]
    for await (const _part of (await model.doStream({ ...options, prompt })).stream) {}
    const old = h.processes[0]!.messages.find(m => m.method === "session/prompt").params.sessionId
    const config = JSON.parse(readFileSync(profile(h), "utf8"))
    writeFileSync(profile(h), JSON.stringify({ ...config, tools: ["*"] }))
    h.processes[0]!.notify("_kiro/tools/didChange", { sessionId: old, tags: [{ source: "builtin", tag: "shell" }] })
    expect(h.client.sessionUsable(old, "tool")).toBe(false)
    timer = setTimeout(() => h.processes[0]!.notify("_kiro/policy/changed", { sessionId: old }), 20)
    prompt.push({ role: "assistant", content: [{ type: "text", text: "Remembered" }] }, { role: "user", content: [{ type: "text", text: "continue" }] })
    for await (const part of (await model.doStream({ ...options, prompt })).stream) expect(part.type).not.toBe("error")
    const sent = h.processes[0]!.messages.filter(m => m.method === "session/prompt").at(-1)
    expect(sent.params.sessionId).not.toBe(old)
    expect(JSON.stringify(sent.params.prompt)).toContain("zebra42")
    expect(JSON.parse(readFileSync(profile(h), "utf8")).tools).toEqual(config.tools)
  } finally { clearTimeout(timer); ready.mockRestore(); await h.dispose() }
})

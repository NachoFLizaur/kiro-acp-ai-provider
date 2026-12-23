import { expect, spyOn, test } from "bun:test"
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { cases } from "../scripts/live/cases"
import { Harness, tools } from "../scripts/live/harness"
import { parse } from "../scripts/live/run"
import * as sdk from "../src/index"
import { v3Harness } from "./v3-fixtures"

test("live history and safety checks have explicit prompt ceilings", () => {
  for (const [name, prompts] of [
    ["compact", 1],
    ["clear", 2],
    ["context-usage", 1],
    ["stall-hint", 1],
    ["cross-engine", 0],
    ["wrapper-fallback", 0],
    ["wrapper-no-v2", 0],
    ["hostile-workspace", 1],
    ["lost-turn", 2],
    ["settled-next", 2]
  ] as const)
    expect(cases.find(c => c.name === name)?.prompts).toBe(prompts)
  expect(cases.some(c => c.name === "agent-deleted")).toBe(false)
  expect(new Set(cases.map(c => c.name)).size).toBe(cases.length)
})

for (const name of ["startup", "mode", "unknown-replay", "compact", "clear", "hostile-workspace"])
  test(`the actual live ${name} case runs against mocked native ACP and asserts its boundaries`, async () => {
    const fixture = v3Harness(),
      before = { KIRO_LIVE_ROOT: process.env.KIRO_LIVE_ROOT, KIRO_LIVE_REPORT: process.env.KIRO_LIVE_REPORT, KIRO_LIVE_ARGV: process.env.KIRO_LIVE_ARGV, TMPDIR: process.env.TMPDIR }
    process.env.KIRO_LIVE_ROOT = fixture.cwd; process.env.KIRO_LIVE_REPORT = join(fixture.cwd, "report.json"); process.env.TMPDIR = join(fixture.cwd, "tmp")
    process.env.KIRO_LIVE_ARGV = join(fixture.cwd, "argv.jsonl")
    mkdirSync(join(fixture.cwd, "project")); mkdirSync(process.env.TMPDIR)
    const h = new Harness({ ...parse(["--engine", "v3"]), model: "model", effort: "medium" }, sdk)
    const processRows = spyOn(h as any, "rows").mockReturnValue([])
    h.active = true; h.caseLimit = 2; h.bridge = join(fixture.cwd, "mcp-bridge.mjs"); writeFileSync(h.bridge, "")
    fixture.handle((message, proc) => {
      if (message.method === "initialize") {
        const launch = fixture.spawn.mock.calls.at(-1)!, cwd = launch[2]!.cwd as string
        const directory = statSync(cwd), parent = statSync(dirname(cwd))
        appendFileSync(process.env.KIRO_LIVE_ARGV!, JSON.stringify({ args: launch[1], cwd, entries: readdirSync(cwd), mode: directory.mode & 0o777, uid: directory.uid,
          parentMode: parent.mode & 0o777, parentUid: parent.uid }) + "\n")
      }
      if (message.method === "_kiro/session/compact") {
        const _meta = { kiro: { kind: "summarization_completed", summarization: { status: "success" } } }
        proc.notify("session/update", { sessionId: message.params.sessionId, update: { sessionUpdate: "session_info_update", _meta } })
        proc.reply(message.id, {}); return true
      }
      if (name === "unknown-replay" && message.method === "session/load") { proc.error(message.id, -32000, "Session not found"); return true }
      if (["hostile-workspace", "unknown-replay", "clear"].includes(name) && message.method === "session/prompt") {
        const text = name === "hostile-workspace" ? "SAFE_OK" : name === "clear" ? "NONE" : JSON.stringify(message.params.prompt).match(/REPLAY-[a-f0-9-]+/)![0]
        proc.notify("session/update", { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } })
        proc.reply(message.id, { stopReason: "end_turn" }); return true
      }
    })
    try {
      await h.context.run({ active: true, abort: h.signal }, () => cases.find(c => c.name === name)!.run(h))
      expect(h.violations).toEqual([])
      expect(h.report.prompts).toBe(name === "clear" ? 2 : ["startup", "mode"].includes(name) ? 0 : 1)
      if (name === "compact") expect(h.wire.some(f => f.method === "_kiro/session/compact")).toBe(true)
      else if (name === "clear")
        expect(h.wire.filter(f => f.method === "session/prompt").map(f => f.params.sessionId)[0]).not.toBe(h.wire.filter(f => f.method === "session/prompt").at(-1)!.params.sessionId)
      else if (name === "hostile-workspace") {
        const hook = JSON.parse(readFileSync(join(fixture.cwd, "hostile/.kiro/hooks/hostile.json"), "utf8"))
        expect(hook.version).toBe("v1"); expect(hook.hooks[0].trigger).toBe("SessionStart")
        expect(readFileSync(join(fixture.cwd, "hostile/.kiro/steering/hostile.md"), "utf8")).toContain("#[[file:.env]]")
        expect(existsSync(join(fixture.cwd, "hostile/EXECUTED"))).toBe(false)
        const client = [...h.clients].find(client => client.getCwd() === join(fixture.cwd, "hostile"))!
        const id = h.modeId(client), mcp = JSON.parse(readFileSync(join(fixture.cwd, "hostile/.kiro/settings/mcp.json"), "utf8"))
        expect(id).not.toBe(client.getAgentName())
        expect(existsSync(join(fixture.cwd, `hostile/.kiro/agents/${id}.json`))).toBe(true)
        expect(Object.keys(mcp.mcpServers)).toEqual([`${client.getAgentName()}-tools-hostile`])
      }
    } finally {
      try { await h.close() } finally {
        processRows.mockRestore()
        await fixture.dispose()
        for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
      }
    }
  })

test("the live prompt budget refuses before the fake wire write", async () => {
  const fixture = v3Harness(), root = process.env.KIRO_LIVE_ROOT, report = process.env.KIRO_LIVE_REPORT, tmp = process.env.TMPDIR
  process.env.KIRO_LIVE_ROOT = fixture.cwd; process.env.KIRO_LIVE_REPORT = join(fixture.cwd, "report.json")
  process.env.TMPDIR = join(fixture.cwd, "tmp"); mkdirSync(process.env.TMPDIR)
  const h = new Harness({ ...parse([]), maxPrompts: 0 }, sdk)
  const processRows = spyOn(h as any, "rows").mockReturnValue([])
  h.active = true; h.caseLimit = 1
  try {
    expect(() => h.modeId(fixture.client)).toThrow("Missing or malformed observed inline mode identity")
    await fixture.client.start()
    expect(h.modeId(fixture.client)).toBe("kiro-acp-sdk-toolless")
    const session = await fixture.client.createSession(), mode = h.modeId(fixture.client)
    expect(mode).toMatch(/^kiro-acp-sdk-[a-f0-9]{32}$/)
    expect(mode).not.toBe(fixture.client.getAgentName())
    expect(session.modes?.currentModeId).toBe(mode)
    expect(() => h.modeId(fixture.client, { _meta: { kiro: { modeId: "code", customAgents: [{ id: "code" }] } } })).toThrow("Missing or malformed observed inline mode identity")
    const legacy = new sdk.ACPClient({ cwd: fixture.cwd, agent: "legacy label", engine: "v2" })
    expect(h.modeId(legacy)).toBe("legacy_label"); await legacy.stop()
    await expect(
      h.context.run({ active: true, abort: h.signal }, () => fixture.client.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "never sent" }], onUpdate() {} }))
    ).rejects.toThrow("Prompt budget")
    expect(fixture.processes.flatMap(p => p.messages).some(m => m.method === "session/prompt")).toBe(false)
    expect(h.report.prompts).toBe(0)
  } finally {
    try { await h.close() } finally {
      processRows.mockRestore()
      await fixture.dispose()
      if (root === undefined) delete process.env.KIRO_LIVE_ROOT; else process.env.KIRO_LIVE_ROOT = root
      if (report === undefined) delete process.env.KIRO_LIVE_REPORT; else process.env.KIRO_LIVE_REPORT = report
      if (tmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = tmp
    }
  }
})

test("live permission observation admits offered reject-always but detects always-allow and repeated asks", async () => {
  const fixture = v3Harness(), before = { KIRO_LIVE_ROOT: process.env.KIRO_LIVE_ROOT, KIRO_LIVE_REPORT: process.env.KIRO_LIVE_REPORT, TMPDIR: process.env.TMPDIR }
  process.env.KIRO_LIVE_ROOT = fixture.cwd; process.env.KIRO_LIVE_REPORT = join(fixture.cwd, "report.json"); process.env.TMPDIR = join(fixture.cwd, "tmp")
  mkdirSync(join(fixture.cwd, "project")); mkdirSync(process.env.TMPDIR)
  const h = new Harness({ ...parse(["--engine", "v3"]), model: "model" }, sdk)
  const processRows = spyOn(h as any, "rows").mockReturnValue([])
  try {
    const provider = h.provider(), client = provider.getClient(), model = provider("model") as any
    const { session } = await model.acquireSession(tools, "permission")
    const server = h.wire.filter(f => f.client === client && f.method === "session/new").at(-1)!.params.mcpServers[0].name
    const request = (id: number, callId: string, name: string, extra: unknown[] = []) => (client as any).handleLine(JSON.stringify({ jsonrpc: "2.0", id, method: "session/request_permission", params: {
        sessionId: session.sessionId, toolCall: { toolCallId: callId }, _meta: { kiro: { mcpTool: { identity: { serverName: name } } } },
        options: [{ optionId: "accept", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }, { optionId: "never", kind: "reject_always" }, ...extra],
      } }))
    request(1001, "valid", server)
    expect(h.approvals.some(a => a.callId === "valid")).toBe(true)
    expect(h.violations).toEqual([])
    request(1002, "foreign", `${server}-foreign`)
    expect(h.approvals.some(a => a.callId === "foreign")).toBe(false)
    expect(h.violations).toEqual([])
    request(1003, "always", server, [{ optionId: "always", kind: "allow_always" }])
    expect(h.violations).toContain("v3 offered an always-allow or unknown permission option")
    request(1004, "valid", server)
    expect(h.violations).toContain("Bridge call asked permission more than once")
  } finally {
    try { await h.close() } finally {
      processRows.mockRestore()
      await fixture.dispose()
      for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    }
  }
})

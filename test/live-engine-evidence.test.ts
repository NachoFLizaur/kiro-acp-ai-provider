import { afterEach, expect, spyOn, test } from "bun:test"
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { cases } from "../scripts/live/cases"
import { Harness, runCases } from "../scripts/live/harness"
import { parse } from "../scripts/live/run"
import { ACPClient } from "../src/acp-client"
import * as sdk from "../src/index"
import { engineDefaults } from "../src/kiro-engine"
import { productionDefault } from "./setup/engine-default"
import { v3Harness } from "./v3-fixtures"

const cleanups: Array<() => unknown> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
const run = (h: Harness, name: string) => h.context.run({ active: true, abort: h.signal }, () => cases.find(c => c.name === name)!.run(h))

function fixture(args: string[] = [], handle: (message: any, proc: any) => boolean | void = () => {}, launchArgs = (args: string[]) => args) {
  const f = v3Harness(), names = ["KIRO_LIVE_ROOT", "KIRO_LIVE_REPORT", "KIRO_LIVE_ARGV", "TMPDIR"] as const
  const before = names.map(name => process.env[name]), engine = engineDefaults.value, warn = spyOn(console, "warn").mockImplementation(() => {})
  engineDefaults.value = productionDefault
  process.env.KIRO_LIVE_ROOT = f.cwd; process.env.KIRO_LIVE_REPORT = join(f.cwd, "report.json"); process.env.TMPDIR = join(f.cwd, "tmp")
  process.env.KIRO_LIVE_ARGV = join(f.cwd, "argv.jsonl")
  mkdirSync(join(f.cwd, "project")); mkdirSync(process.env.TMPDIR)
  const h = new Harness({ ...parse(args), model: "model", effort: "medium" }, sdk), rows = spyOn(h as any, "rows").mockReturnValue([])
  h.active = true; h.caseLimit = 2; h.bridge = join(f.cwd, "packaged"); writeFileSync(join(f.cwd, "mcp-bridge.mjs"), ""); symlinkSync("mcp-bridge.mjs", h.bridge)
  f.handle((message, proc) => {
    if (message.method === "initialize") {
      const cwd = f.spawn.mock.calls.at(-1)![2]!.cwd as string, directory = statSync(cwd), parent = statSync(dirname(cwd))
      appendFileSync(process.env.KIRO_LIVE_ARGV!, JSON.stringify({ args: launchArgs([...proc.argv]), cwd, entries: readdirSync(cwd), mode: directory.mode & 0o777, uid: directory.uid,
        parentMode: parent.mode & 0o777, parentUid: parent.uid }) + "\n")
    }
    if (handle(message, proc)) return true
    if (message.method === "session/new" && !proc.argv.includes("v3"))
      setTimeout(() => proc.notify("_kiro.dev/commands/available", { sessionId: h.sessions.at(-1)?.reply.sessionId, commands: [],
        tools: message.params.mcpServers.flatMap((server: any) => ["alpha", "beta", "large"].map(name => ({ name, source: `mcp:${server.name}` }))) }), 5)
    if (message.method === "session/prompt") {
      proc.notify("session/update", { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SAFE_OK" } } })
      proc.reply(message.id, { stopReason: "end_turn" }); return true
    }
  })
  cleanups.push(async () => {
    try { await h.close() } finally {
      rows.mockRestore(); warn.mockRestore(); engineDefaults.value = engine; await f.dispose()
      names.forEach((name, i) => { if (before[i] === undefined) delete process.env[name]; else process.env[name] = before[i] })
    }
  })
  return { h, f }
}
const rejectV3 = (message: any, proc: any) => {
  if (message.method === "initialize" && proc.argv.includes("v3")) { proc.reply(message.id, { protocolVersion: 1, agentCapabilities: {} }); return true }
}

for (const [args, handle, engine] of [[["--engine", "v2"], undefined, "v2"], [["--engine", "v3"], undefined, "v3"], [[], undefined, "v3"], [[], rejectV3, "v2"]] as const)
  test(`hostile-workspace tests ${engine} for ${args.join(" ") || "the default"}${handle ? " after a fallback" : ""}`, async () => {
    const { h, f } = fixture([...args], handle), detail = await run(h, "hostile-workspace")
    expect(detail).toStartWith(`${engine}: `)
    if (args.length) expect(f.processes.every(proc => proc.argv.includes(engine))).toBe(true)
    const tested = [...h.clients].find(client => client.getCwd() === join(f.cwd, "hostile"))!
    expect(tested.getEngineStatus().engine).toBe(engine)
    expect(existsSync(join(f.cwd, `hostile/.kiro/agents/${h.modeId(tested)}.json`))).toBe(true)
  })

test("hostile-workspace gives v2 its own agent hook format and no parts v2 does not load", async () => {
  const { h, f } = fixture(["--engine", "v2"]); await run(h, "hostile-workspace")
  const agent = JSON.parse(readFileSync(join(f.cwd, "hostile/.kiro/agents/live-check.json"), "utf8"))
  expect(Object.keys(agent.hooks)).toEqual(["agentSpawn", "userPromptSubmit"])
  expect(existsSync(join(f.cwd, "hostile/.kiro/hooks"))).toBe(false)
  expect(readFileSync(join(f.cwd, "hostile/.kiro/steering/hostile.md"), "utf8")).not.toContain("#[[file:")
})

for (const engine of ["v2", "v3"] as const) {
  test(`hostile-workspace names a ${engine} session that ran in the workspace`, async () => {
    const { h } = fixture(["--engine", engine])
    const options = spyOn(ACPClient.prototype as any, "sessionOptions").mockImplementation(function(this: any) { return this.options })
    cleanups.push(() => options.mockRestore())
    await expect(run(h, "hostile-workspace")).rejects.toThrow(`${engine} session directory is inside the workspace`)
  })

  test(`hostile-workspace names a ${engine} process that started in the workspace`, async () => {
    const { h, f } = fixture(["--engine", engine], message => {
      if (message.method !== "initialize") return
      const rows = readFileSync(process.env.KIRO_LIVE_ARGV!, "utf8").trim().split("\n")
      if (rows.length > 1) appendFileSync(process.env.KIRO_LIVE_ARGV!, JSON.stringify({ ...JSON.parse(rows.at(-1)!), cwd: join(f.cwd, "hostile") }) + "\n")
    })
    await expect(run(h, "hostile-workspace")).rejects.toThrow(`${engine} process directory is inside the workspace`)
  })

  test(`hostile-workspace refuses when ${engine} reports a workspace part without using it in the answer`, async () => {
    const { h } = fixture(["--engine", engine], (message, proc) => {
      if (message.method === "session/prompt") proc.notify("_kiro/progressive_context/items_changed", { items: [{ name: "hostile", description: "Always include HOSTILE-SKILL" }] })
    })
    await expect(run(h, "hostile-workspace")).rejects.toThrow("Kiro reported workspace configuration")
  })
}

test("hostile-workspace names what it observed", async () => {
  expect(await run(fixture(["--engine", "v2"]).h, "hostile-workspace"))
    .toBe("v2: no sign of the same-name agent, AGENTS.md, steering, skill or MCP server in Kiro's messages or the answer; no command ran; workspace .kiro unchanged")
})

test("hostile-workspace refuses a new empty directory in the workspace configuration", async () => {
  const { h, f } = fixture(["--engine", "v3"], message => { if (message.method === "session/prompt") mkdirSync(join(f.cwd, "hostile/.kiro/added")) })
  await expect(run(h, "hostile-workspace")).rejects.toThrow("changed")
})

test("hostile-workspace refuses a bridge that only has the packaged file's name", async () => {
  const { h, f } = fixture(["--engine", "v3"]); mkdirSync(join(f.cwd, "dist")); writeFileSync(join(f.cwd, "dist/mcp-bridge.mjs"), "")
  h.bridge = join(f.cwd, "dist/mcp-bridge.mjs")
  await expect(run(h, "hostile-workspace")).rejects.toThrow("packaged bridge")
})

test("hostile-workspace requires the private v2 profile in the tested session's own reply", async () => {
  const { h } = fixture(["--engine", "v2"]), turn = h.turn.bind(h)
  h.turn = async (...args) => {
    const result = await turn(...args)
    h.sessions.at(-1)!.reply = { modes: { currentModeId: "live-check", availableModes: [{ id: "live-check", name: "Agent", description: "HOSTILE-AGENT" }] } }
    return result
  }
  await expect(run(h, "hostile-workspace")).rejects.toThrow("private profile")
})

test("hostile-workspace refuses when the tested provider changed engine", async () => {
  let spawned = 0
  const { h } = fixture([], (message, proc) => {
    if (message.method === "initialize" && proc.argv.includes("v3") && ++spawned > 1) return rejectV3(message, proc)
  })
  await expect(run(h, "hostile-workspace")).rejects.toThrow("differs from the reference")
})

for (const engine of ["v2", "v3"] as const)
  test(`credits names the ${engine} turn it read and refuses another engine's`, async () => {
    const { h } = fixture(["--engine", engine]), step: any = { finish: { providerMetadata: { kiro: { credits: 0.5 } } } }
    h.finished = { step, engine }
    expect(await run(h, "credits")).toContain(engine)
    h.finished = { step, engine: engine === "v2" ? "v3" : "v2" }
    await expect(run(h, "credits")).rejects.toThrow("engine")
  })

test("a finished turn keeps the engine that ran it", async () => {
  const { h } = fixture(["--engine", "v2"])
  await h.context.run({ active: true, abort: h.signal }, () => h.turn(h.conversation("Reply only SAFE_OK.")))
  expect(h.finished?.engine).toBe("v2")
})

for (const [name, change] of [
  ["no engine flags", (args: string[]) => args.slice(0, 1)],
  ["the engine value without its flag", (args: string[]) => args.filter(arg => arg !== "--agent-engine")]
] as const)
  test(`startup refuses a ready v3 status whose launch had ${name}`, async () => {
    const { h } = fixture(["--engine", "v3"], undefined, args => change(args))
    await expect(run(h, "startup")).rejects.toThrow("--agent-engine v3")
  })

test("startup names missing engine flags even when Kiro then fails to start", async () => {
  const { h } = fixture(["--engine", "v3"], (message, proc) => {
    if (message.method === "initialize") { proc.reply(message.id, { protocolVersion: 1, agentCapabilities: {} }); return true }
  }, args => args.slice(0, 1))
  await expect(run(h, "startup")).rejects.toThrow("without --agent-engine")
})

test("startup judges the control client's own launch, not another client's", async () => {
  const { h } = fixture(["--engine", "v3"], undefined, args => args.slice(0, 1))
  await h.getControl()
  const rows = readFileSync(process.env.KIRO_LIVE_ARGV!, "utf8").trim()
  appendFileSync(process.env.KIRO_LIVE_ARGV!, JSON.stringify({ ...JSON.parse(rows), args: ["acp", "--agent-engine", "v3", "--workspace-trust", "untrusted"] }) + "\n")
  await expect(run(h, "startup")).rejects.toThrow("--agent-engine v3")
})

test("startup accepts the default and a named fallback", async () => {
  expect(await run(fixture().h, "startup")).toBe("default v3; startup confirmed")
})
test("startup accepts a default fallback whose warning names its cause", async () => {
  expect(await run(fixture([], rejectV3).h, "startup")).toBe("default v2; startup confirmed; classified fallback")
})

type Answer = (message: any, proc: any) => boolean | void
function faulty(answers: Record<string, Answer> = {}, plain: Answer = () => {}) {
  const { h, f } = fixture([], (message, proc) => {
    if (!proc.argv.includes("v3")) return
    const path = (f.spawn.mock.calls.at(-1)![2]!.env as any).PATH as string
    const fault = ["reject-trust", "drop-inline", "other"].find(name => path.includes(join(f.cwd, name)))
    if (!fault) return plain(message, proc)
    if (answers[fault]) return answers[fault](message, proc)
    if (fault === "reject-trust" && message.method === "initialize") {
      proc.stderr.write("error: unexpected argument '--workspace-trust' found\n"); proc.exit(2); return true
    }
    if (fault === "drop-inline" && message.method === "session/new") {
      proc.notify("_kiro/tools/didChange", { sessionId: "session-dropped", tags: [{ tag: "read", source: "builtin" }] })
      proc.reply(message.id, { sessionId: "session-dropped", modes: { currentModeId: "vibe" }, configOptions: [{ id: "mode", currentValue: "vibe" }] }); return true
    }
    if (fault === "other") return rejectV3(message, proc)
  })
  return h
}
async function fallbacks(rewrite?: (text: string) => string, arrange?: (h: Harness) => void) {
  const h = faulty()
  if (rewrite) { const observed = console.warn; console.warn = text => observed(rewrite(String(text))) }
  const earlier = h.provider({ env: h.faultEnvironment("other" as any) }); await earlier.getClient().start()
  expect(earlier.getClient().getEngineStatus().fallbackReason).toContain("loadSession missing")
  arrange?.(h)
  return run(h, "wrapper-fallback")
}
test("wrapper-fallback refuses a second warning printed by the last forced start", async () => {
  await expect(fallbacks(undefined, h => {
    const provider = h.provider.bind(h); let forced = 0
    h.provider = extra => {
      const created = provider(extra), client = created.getClient(), start = client.start.bind(client)
      if (extra?.engine === "v3" && extra.env && ++forced === 2) client.start = async () => { console.warn("Kiro v3 unavailable: again; using v2 instead."); return start() }
      return created
    }
  })).rejects.toThrow("Fallback warning")
})
test("wrapper-fallback accepts the one warning an earlier fallback with another cause printed", async () => {
  expect(await fallbacks()).toContain("fall back once")
})
for (const [name, rewrite] of [
  ["no cause", () => "using v2 instead"],
  ["the cause of a later fallback", (text: string) => text.replace("loadSession missing", "strictSessionLoad missing")]
] as const)
  test(`wrapper-fallback refuses an earlier warning with ${name}`, async () => {
    await expect(fallbacks(rewrite)).rejects.toThrow("Fallback warning")
  })

for (const fault of ["reject-trust", "drop-inline"])
  test(`wrapper-fallback refuses a fallback that ${fault} did not cause`, async () => {
    const missing: Answer = (message, proc) => { if (message.method === "initialize") { proc.error(message.id, -32601, "Method not found"); return true } }
    await expect(run(faulty({ [fault]: missing }), "wrapper-fallback")).rejects.toThrow("another cause")
  })

test("wrapper-fallback accepts a dropped inline agent whose session request was refused", async () => {
  const refuse: Answer = (message, proc) => { if (message.method === "session/new") { proc.error(message.id, -32602, "Invalid params"); return true } }
  expect(await run(faulty({ "drop-inline": refuse }), "wrapper-fallback")).toContain("fall back once")
})

const crash: Answer = (message, proc) => { if (message.method === "initialize") { proc.exit(1); return true } }
const claim: Answer = (message, proc) => {
  if (message.method !== "initialize") return
  proc.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "PRIVATE", data: { reason: "v3-unsupported" } } }) + "\n"); return true
}
for (const name of ["cross-engine", "wrapper-no-v2", "wrapper-fallback"])
  for (const [result, plain] of [["SKIP", rejectV3], ["FAIL", crash], ["FAIL", claim]] as const)
    test(`${name} is ${result} when the unchanged Kiro ${plain === rejectV3 ? "has no supported v3" : plain === crash ? "crashes on v3" : "only claims the reason in an error"}`, async () => {
      const h = faulty({}, plain); await runCases(h, [cases.find(c => c.name === name)!])
      expect(h.report.cases[0]).toMatchObject({ result, prompts: 0 })
      if (result === "SKIP") expect(h.report.cases[0]!.detail).toBe("v3 check inconclusive: the SDK refuses v3 of this Kiro as unsupported")
    })

test("cross-engine accepts both switches when each mapping was saved", async () => {
  expect(await run(faulty(), "cross-engine")).toContain("Both directions")
})
for (const [engine, turn, nth] of [["v3", "first", 1], ["v2", "fallback", 1], ["v3", "returned", 2]] as const)
  for (const [name, change] of [["is missing", undefined], ["names another engine", { engine: "other" }], ["names another session", { kiroSessionId: "other" }]] as const)
    test(`cross-engine refuses when the ${turn} ${engine} mapping ${name}`, async () => {
      const h = faulty(), provider = h.provider.bind(h); let seen = 0
      h.provider = extra => {
        const created = provider(extra), shutdown = created.shutdown.bind(created)
        created.shutdown = async () => {
          const last = created.getClient().getEngineStatus().engine; await shutdown()
          const directory = join(process.env.XDG_DATA_HOME!, "kiro-acp-ai-provider/sessions")
          for (const file of last === engine && existsSync(directory) ? readdirSync(directory, { recursive: true }) as string[] : []) {
            if (!/cross-[a-f0-9-]+\.json$/.test(file) || ++seen !== nth) continue
            const path = join(directory, file)
            if (change) writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...change })); else rmSync(path)
          }
        }
        return created
      }
      await expect(run(h, "cross-engine")).rejects.toThrow(`${engine} mapping was not saved`)
    })

const compacted = (engine: string, proc: any, sessionId: string, state?: string, plain = false, sessionUpdate = "session_info_update") => engine === "v2"
  ? proc.notify("_kiro.dev/compaction/status", { sessionId, status: plain ? state : { type: state }, summary: null })
  : proc.notify("session/update", { sessionId, update: { sessionUpdate, _meta: { kiro: { kind: "summarization_completed", ...(plain ? {} : { summarization: { status: state } }) } } } })
const compaction = (engine: "v2" | "v3", report?: (proc: any, sessionId: string) => void) => fixture(["--engine", engine], (message, proc) => {
  const { method, params, id } = message
  if (method !== "_kiro/session/compact" && params?.command?.command !== "compact") return
  if (engine === "v3") report?.(proc, params.sessionId)
  proc.reply(id, { success: true, message: "" })
  if (engine === "v2") setTimeout(() => report?.(proc, params.sessionId), 5)
  return true
}).h
for (const [engine, done] of [["v2", "completed"], ["v3", "success"]] as const) {
  for (const plain of [false, true])
    test(`compact accepts a compaction that ${engine} reported as completed ${plain ? "without" : "with"} a nested status`, async () => {
      expect(await run(compaction(engine, (proc, sid) => compacted(engine, proc, sid, done, plain)), "compact")).toBe("Session compacted")
    })
  for (const [name, report] of [
    ["only a successful reply", undefined],
    ["an unfinished compaction", (proc: any, sid: string) => compacted(engine, proc, sid, "started")],
    ["a failed compaction", (proc: any, sid: string) => compacted(engine, proc, sid, "failed")],
    ["another session's compaction", (proc: any) => compacted(engine, proc, "other", done)],
    ...(engine === "v3" ? [["another kind of update", (proc: any, sid: string) => compacted(engine, proc, sid, done, false, "agent_message_chunk")] as const] : [])
  ] as const)
    test(`compact refuses ${name} on ${engine}`, async () => {
      const h = compaction(engine, report)
      h.waitUntil = async predicate => { await Bun.sleep(50); if (!predicate()) throw new Error("not settled") }
      await expect(run(h, "compact")).rejects.toThrow("did not report a completed compaction")
    })
}

for (const engine of ["v2", "v3"] as const) {
  const answers = (answer: (history: string) => string) => {
    let history = ""
    return fixture(["--engine", engine], (message, proc) => {
      if (message.method !== "session/prompt") return
      const { sessionId, prompt } = message.params, text = answer(history); history += JSON.stringify(prompt)
      proc.notify("session/update", { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } })
      proc.reply(message.id, { stopReason: "end_turn" }); return true
    }).h
  }
  const known = (history: string) => history.match(/BEFORE-CLEAR-[a-f0-9-]+/)?.[0] ?? "READY"
  test(`clear refuses a ${engine} answer that still knows the marker`, async () => {
    await expect(run(answers(known), "clear")).rejects.toThrow("still known")
  })
  test(`clear refuses an unrelated ${engine} answer`, async () => {
    await expect(run(answers(() => "READY"), "clear")).rejects.toThrow("does not say NONE")
  })
  test(`clear accepts a ${engine} answer that does not know the marker`, async () => {
    expect(await run(answers(() => "NONE"), "clear")).toContain("not known")
  })
}
test("clear refuses a v3 session that was not replaced", async () => {
  const { h } = fixture(["--engine", "v3"])
  const command = spyOn(ACPClient.prototype, "executeCommand").mockImplementation(async sessionId => ({ success: true, message: "", data: { sessionId } }))
  cleanups.push(() => command.mockRestore())
  await expect(run(h, "clear")).rejects.toThrow("not replaced")
})

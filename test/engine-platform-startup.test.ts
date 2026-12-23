import { expect, spyOn } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { delimiter, join } from "node:path"
import { tmpdir } from "node:os"
import { ACPClient, KiroACPError, isKiroNotLoggedInError } from "../src/acp-client"
import { KiroV3CompatibilityError, engineDefaults, engineFor } from "../src/kiro-engine"
import { KiroV2CompatibilityError } from "../src/engine-startup"
import { resetEngineCompatibility } from "../src/engine-selection"
import { isolatedTests } from "./v3-contract-process"

const test = isolatedTests(import.meta.url)
const unsupported = "V3 is currently not supported on this system"
const disabled = "Your administrator has turned off the Kiro CLI V2 agent on this device."
const loggedOut = "Not logged in. Set the KIRO_API_KEY environment variable or run `kiro-cli login` first."
const loader = "/w/kirocli/bin/kiro-cli: /lib/aarch64-linux-gnu/libm.so.6: version `GLIBC_2.29' not found (required by /w/kirocli/bin/kiro-cli)"
const authStub = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: false,
    promptCapabilities: { image: false, audio: false, embeddedContext: false },
    mcpCapabilities: { http: false, sse: false },
    sessionCapabilities: {},
    auth: {}
  },
  authMethods: [{ id: "kiro-login", name: "Kiro Login", description: "Run 'kiro-cli login' in a terminal, then reconnect to this agent. See https://kiro.dev/docs/cli/authentication/" }],
  agentInfo: { name: "Kiro CLI Agent", title: "Kiro CLI Agent", version: "3.10.2" }
}

function fixture(settings: Record<string, unknown>) {
  resetEngineCompatibility()
  engineDefaults.value = "v3"
  const root = mkdtempSync(join(tmpdir(), "engine-platform-")), bin = join(root, "bin"), cwd = join(root, "workspace"), config = join(root, "config.json"), log = join(root, "launches.jsonl")
  mkdirSync(bin); mkdirSync(cwd)
  const executable = join(bin, "kiro-cli")
  writeFileSync(executable, `#!${process.execPath}
const fs = require("node:fs"), rl = require("node:readline");
const args = process.argv.slice(2), engine = args.includes("--agent-engine") ? args[args.indexOf("--agent-engine") + 1] : "v2";
const settings = JSON.parse(fs.readFileSync(process.env.FAKE_KIRO_CONFIG, "utf8")), failure = settings[engine];
fs.appendFileSync(process.env.FAKE_KIRO_LOG, JSON.stringify({ event: "launch", engine, args }) + "\\n");
const out = value => process.stdout.write(JSON.stringify(value) + "\\n");
if (failure?.channel === "exit") { process.stderr.write(failure.text + "\\n"); process.exit(failure.code ?? 1); }
const input = rl.createInterface({ input: process.stdin });
input.on("line", line => {
 const m = JSON.parse(line); fs.appendFileSync(process.env.FAKE_KIRO_LOG, JSON.stringify({ event: "request", engine, method: m.method }) + "\\n");
 if (failure && m.method === (failure.method ?? "initialize")) {
  if (failure.channel === "stderr") { process.stderr.write(failure.text + "\\n"); process.exit(failure.code ?? 1); }
  if (failure.channel === "rpc") { if (failure.stderr) process.stderr.write(failure.stderr + "\\n"); setTimeout(() => out({ jsonrpc: "2.0", id: m.id, error: { code: failure.code ?? -32000, message: failure.text } }), failure.stderr ? 20 : 0); return; }
  if (failure.channel === "stub") { if (failure.text) process.stderr.write(failure.text + "\\n"); setTimeout(() => out({ jsonrpc: "2.0", id: m.id, result: settings.authStub }), 10); return; }
 }
 if (m.method === "initialize") out({ jsonrpc: "2.0", id: m.id, result: engine === "v2" ? { agentInfo: { name: "kiro-cli", version: "3.10.2" }, agentCapabilities: {} } : { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} }, _meta: { kiro: { strictSessionLoad: true } } } } });
 else if (m.method === "session/new") { const mode = m.params._meta.kiro.modeId; out({ jsonrpc: "2.0", method: "_kiro/tools/didChange", params: { sessionId: "probe", tags: [] } }); out({ jsonrpc: "2.0", id: m.id, result: { sessionId: "probe", modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }] } }); }
 else if (m.method === "session/close") out({ jsonrpc: "2.0", id: m.id, result: {} });
});
input.on("close", () => process.exit(0));
`)
  chmodSync(executable, 0o755)
  writeFileSync(join(bin, "kiro-cli.cmd"), `@echo off\r\n"${process.execPath}" "${executable}" %*\r\n`)
  const configure = (value: Record<string, unknown>) => writeFileSync(config, JSON.stringify(value))
  configure(settings)
  const clients: ACPClient[] = [], warn = spyOn(console, "warn").mockImplementation(() => {})
  return { warn, configure,
    client(engine?: "v2" | "v3", overrideCwd = cwd) {
      const client = new ACPClient({ cwd: overrideCwd, ...(engine ? { engine } : {}), env: { PATH: bin + delimiter + join(root, "absent"), FAKE_KIRO_CONFIG: config, FAKE_KIRO_LOG: log } }); clients.push(client); return client
    },
    invalidCwd() { const file = join(root, `not-a-directory\n${unsupported}\n${disabled}\n`); writeFileSync(file, "file"); return file },
    records() { try { return readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) } catch { return [] } },
    async dispose() { for (const client of clients) await client.stop(); warn.mockRestore(); resetEngineCompatibility(); rmSync(root, { recursive: true, force: true }) },
  }
}

for (const channel of ["exit", "stderr", "stderr exit zero", "rpc", "rpc parameter error", "probe rpc"] as const)
  test(`documented v3 platform refusal is named and default fallback warns once: ${channel}`, async () => {
    const h = fixture({ v3: { channel: channel === "probe rpc" || channel === "rpc parameter error" ? "rpc" : channel === "stderr exit zero" ? "stderr" : channel, text: unsupported,
        ...(channel === "probe rpc" ? { method: "session/new" } : {}), ...(channel === "rpc parameter error" ? { code: -32602 } : channel === "stderr exit zero" ? { code: 0 } : {}) } })
    try {
      for (let i = 0; i < 2; i++) { const client = h.client(); await client.start(); expect(engineFor(client).id).toBe("v2"); expect(client.isRunning()).toBe(true); await client.stop() }
      expect(h.warn.mock.calls).toEqual([[`Kiro v3 unavailable: ${unsupported}; using v2 instead.`]])
      expect(h.records().filter(row => row.event === "launch").map(row => row.engine)).toEqual(["v3", "v2", "v2"])
    } finally { await h.dispose() }
  })

for (const engine of [undefined, "v2"] as const) test(`local configuration errors with a canonical message have no RPC provenance: ${engine ?? "default"}`, async () => {
  const h = fixture({}), client = h.client(engine)
  let local: ReturnType<typeof spyOn> | undefined
  try {
    local = spyOn(client as any, "startProcess").mockRejectedValue(new KiroACPError(engine === "v2" ? disabled : unsupported, -32602))
    const error = await client.start().catch(error => error)
    expect(error).not.toBeInstanceOf(KiroV3CompatibilityError)
    expect(error).not.toBeInstanceOf(KiroV2CompatibilityError)
    expect(h.records().filter(row => row.event === "launch")).toHaveLength(0)
    local.mockRestore(); local = undefined
    const next = h.client(); await next.start()
    expect(engineFor(next).id).toBe("v3")
    expect(h.records().filter(row => row.event === "launch").map(row => row.engine)).toEqual(["v3"])
    expect(h.warn).not.toHaveBeenCalled()
  } finally { local?.mockRestore(); await h.dispose() }
})

test("v2 RPC refusal cannot override a prerequisite diagnostic from its own launch", async () => {
  const h = fixture({ v2: { channel: "rpc", text: disabled, stderr: loggedOut } })
  try {
    const error = await h.client("v2").start().catch(error => error)
    expect(error).not.toBeInstanceOf(KiroV2CompatibilityError)
    expect(error.code).toBe(-32000)
    expect(h.records().filter(row => row.event === "launch").map(row => row.engine)).toEqual(["v2"])
    expect(h.warn).not.toHaveBeenCalled()
  } finally { await h.dispose() }
})

for (const engine of [undefined, "v3", "v2"] as const) test(`local cwd validation cannot counterfeit engine refusals or poison compatibility: ${engine ?? "default"}`, async () => {
  const h = fixture({})
  try {
    const error = await h.client(engine, h.invalidCwd()).start().catch(error => error)
    expect(error.message).toContain("cwd is not a directory")
    expect(error).not.toBeInstanceOf(KiroV3CompatibilityError)
    expect(error).not.toBeInstanceOf(KiroV2CompatibilityError)
    expect(h.records().filter(row => row.event === "launch")).toHaveLength(0)
    const next = h.client(); await next.start()
    expect(engineFor(next).id).toBe("v3")
    expect(h.records().filter(row => row.event === "launch").map(row => row.engine)).toEqual(["v3"])
    expect(h.warn).not.toHaveBeenCalled()
  } finally { await h.dispose() }
})

for (const channel of ["stderr", "rpc"] as const) test(`explicit v3 refuses the documented platform cause without downgrade: ${channel}`, async () => {
  const h = fixture({ v3: { channel, text: unsupported } })
  try {
    const error = await h.client("v3").start().catch(error => error)
    expect(error).toBeInstanceOf(KiroV3CompatibilityError)
    expect(error.message).toContain(unsupported)
    expect(h.records().filter(row => row.event === "launch").map(row => row.engine)).toEqual(["v3"])
    expect(h.warn).not.toHaveBeenCalled()
  } finally { await h.dispose() }
})

for (const channel of ["stderr", "rpc"] as const) test(`managed v2 refusal preserves the combined two-cause format: ${channel}`, async () => {
  const h = fixture({ v3: { channel: "stderr", text: unsupported }, v2: { channel, text: disabled } })
  try {
    const error = await h.client().start().catch(error => error)
    expect(error.message).toBe(`No supported Kiro engine: v3: ${unsupported}; v2: ${disabled}`)
    expect(error.data).toMatchObject({ reason: "engines-unavailable", v3Cause: unsupported, v2Cause: disabled })
    expect(h.records().filter(row => row.event === "launch").map(row => row.engine)).toEqual(["v3", "v2"])
    expect(h.warn).not.toHaveBeenCalled()
  } finally { await h.dispose() }
})

test("explicit v2 names the managed refusal without a flagless retry", async () => {
  const h = fixture({ v2: { channel: "stderr", text: disabled, code: 0 } })
  try {
    const error = await h.client("v2").start().catch(error => error)
    expect(error).toBeInstanceOf(KiroV2CompatibilityError)
    expect(error.message).toContain(disabled)
    expect(h.records().filter(row => row.event === "launch")).toHaveLength(1)
    expect(h.warn).not.toHaveBeenCalled()
  } finally { await h.dispose() }
})

for (const engine of [undefined, "v3", "v2"] as const) test(`loader failure is not engine incompatibility: ${engine ?? "default"}`, async () => {
  const h = fixture({ v3: { channel: "exit", code: 1, text: loader }, v2: { channel: "exit", code: 1, text: loader } })
  try {
    const error = await h.client(engine).start().catch(error => error)
    expect(error.message).toContain("GLIBC_2.29")
    expect(error).not.toBeInstanceOf(KiroV3CompatibilityError)
    expect(error).not.toBeInstanceOf(KiroV2CompatibilityError)
    expect(h.records().filter(row => row.event === "launch").map(row => row.engine)).toEqual([engine ?? "v3"])
    expect(h.warn).not.toHaveBeenCalled()
  } finally { await h.dispose() }
})

for (const engine of [undefined, "v3", "v2"] as const) test(`logged-out exit zero never changes engine: ${engine ?? "default"}`, async () => {
  const h = fixture({ v3: { channel: "exit", code: 0, text: loggedOut }, v2: { channel: "exit", code: 0, text: loggedOut } })
  try {
    const error = await h.client(engine).start().catch(error => error)
    expect(error.message).toContain("Not logged in.")
    expect(error).not.toBeInstanceOf(KiroV3CompatibilityError)
    expect(error).not.toBeInstanceOf(KiroV2CompatibilityError)
    expect(h.records().filter(row => row.event === "launch").map(row => row.engine)).toEqual([engine ?? "v3"])
    expect(h.warn).not.toHaveBeenCalled()
  } finally { await h.dispose() }
})

for (const engine of [undefined, "v3", "v2"] as const) test(`captured unauthenticated initialize stub is a login error, not engine evidence: ${engine ?? "default"}`, async () => {
  const h = fixture({ authStub, v3: { channel: "stub" }, v2: { channel: "stub" } })
  try {
    const error = await h.client(engine).start().catch(error => error)
    expect(isKiroNotLoggedInError(error)).toBe(true)
    expect(h.records().filter(row => row.event === "launch").map(row => row.engine)).toEqual([engine ?? "v3"])
    expect(h.warn).not.toHaveBeenCalled()
    h.configure({})
    const next = h.client(engine); await next.start()
    expect(engineFor(next).id).toBe(engine ?? "v3")
    expect(next.isRunning()).toBe(true)
    expect(h.warn).not.toHaveBeenCalled()
  } finally { await h.dispose() }
})

for (const code of [-32000, -32602]) test(`ACP authentication errors are not engine parameter rejection: ${code}`, async () => {
  const h = fixture({ v3: { channel: "rpc", code, text: `Authentication required. ${loggedOut}` } })
  try {
    const error = await h.client().start().catch(error => error)
    expect(isKiroNotLoggedInError(error)).toBe(true)
    expect(error).not.toBeInstanceOf(KiroV3CompatibilityError)
    expect(h.records().filter(row => row.event === "launch").map(row => row.engine)).toEqual(["v3"])
    expect(h.warn).not.toHaveBeenCalled()
  } finally { await h.dispose() }
})

test("a real refusal RPC keeps its provenance when diagnostic stderr is appended", async () => {
  const h = fixture({ v3: { channel: "rpc", code: -32603, text: unsupported, stderr: "Warning: diagnostic context" } })
  try {
    const client = h.client(); await client.start()
    expect(engineFor(client).id).toBe("v2")
    expect(h.warn.mock.calls).toEqual([[`Kiro v3 unavailable: ${unsupported}; using v2 instead.`]])
  } finally { await h.dispose() }
})

for (const engine of [undefined, "v3", "v2"] as const) test(`explicit login stderr overrides incomplete capability evidence: ${engine ?? "default"}`, async () => {
  const failure = { channel: "stub", text: loggedOut }
  const h = fixture({ authStub: { ...authStub, authMethods: [] }, v3: failure, v2: failure })
  try {
    const client = h.client(engine), error = await client.start().catch(error => error)
    expect(error.message).toContain("Not logged in.")
    expect(error).not.toBeInstanceOf(KiroV3CompatibilityError)
    expect(error).not.toBeInstanceOf(KiroV2CompatibilityError)
    expect(client.isRunning()).toBe(false)
    expect(h.records().filter(row => row.event === "launch").map(row => row.engine)).toEqual([engine ?? "v3"])
    expect(h.warn).not.toHaveBeenCalled()
  } finally { await h.dispose() }
})

test("an authentication -32602 on the start-up session probe is a login error, not engine parameter rejection", async () => {
  const h = fixture({ v3: { channel: "rpc", method: "session/new", code: -32602, text: `Authentication required. ${loggedOut}` } })
  try {
    const error = await h.client().start().catch(error => error)
    expect(isKiroNotLoggedInError(error)).toBe(true)
    expect(error).not.toBeInstanceOf(KiroV3CompatibilityError)
    expect(h.records().filter(row => row.event === "launch").map(row => row.engine)).toEqual(["v3"])
    expect(h.warn).not.toHaveBeenCalled()
  } finally { await h.dispose() }
})

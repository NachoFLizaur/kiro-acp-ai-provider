import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { copyLogin, parse } from "../scripts/live/run"
import { Harness } from "../scripts/live/harness"
import { cases } from "../scripts/live/cases"
import { KiroModeError } from "../src/kiro-engine"

const cleanup: Array<() => void> = []
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn() })
function directory() { const cwd = mkdtempSync(join(tmpdir(), "live-runner-")); cleanup.push(() => rmSync(cwd, { recursive: true, force: true })); return cwd }

test.each(["legacy", "macos", "xdg"])("login snapshots include regular platform database and WAL files (%s)", (kind) => {
  const root = directory(), home = join(root, "home"), target = join(root, "target"), data = join(root, "data"), originalData = join(root, "original-data")
  const old = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = originalData
  cleanup.push(() => { if (old === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = old })
  const from = kind === "macos" ? join(home, "Library", "Application Support", "kiro-cli") : kind === "xdg" ? join(originalData, "kiro-cli") : join(home, ".kiro")
  const to = kind === "macos" ? join(target, "Library", "Application Support", "kiro-cli") : kind === "xdg" ? join(data, "kiro-cli") : join(target, ".kiro")
  mkdirSync(from, { recursive: true })
  for (const suffix of ["", "-wal"]) writeFileSync(join(from, `data.sqlite3${suffix}`), `snapshot${suffix}`)
  copyLogin(home, target, data)
  for (const suffix of ["", "-wal"]) {
    expect(existsSync(join(to, `data.sqlite3${suffix}`))).toBe(true)
    expect(readFileSync(join(from, `data.sqlite3${suffix}`), "utf8")).toBe(`snapshot${suffix}`)
  }
})

test("the default prompt cap covers both full engine runs with margin", () => {
  expect(parse(["--engine", "v2"]).maxPrompts).toBe(12)
  expect(parse(["--engine", "v3"]).maxPrompts).toBe(12)
})

test("restart uses the observed prompted session even after provider.getSessionId clears", async () => {
  const a = {}, b = {}
  const original = { getClient: () => a, getSessionId: () => null, shutdown: async () => {} }
  const restarted = { getClient: () => b, getSessionId: () => null }
  const conversation = { provider: original, headers: { "x-session-affinity": "saved" }, prompt: [] }
  const h: any = { tokens: { alpha: "A", beta: "B" }, wire: [{ client: a, method: "session/prompt", params: { sessionId: "saved-id" } }],
    getBaseline: async () => ({ conversation }), provider: () => restarted,
    conversation: () => ({ provider: restarted }),
    turn: async () => { h.wire.push({ client: b, method: "session/load", params: { sessionId: "saved-id" } }, { client: b, method: "session/prompt", params: { sessionId: "saved-id" } }); return { text: "A B" } },
    promptedSession: (c: any) => (Harness.prototype as any).promptedSession.call(h, c),
  }
  await expect(cases.find(item => item.name === "restart-load")!.run(h)).resolves.toContain("same saved session")
})

test("cancel waits for the observed session rather than treating null as settled", async () => {
  const client = { promptTokens: new Map([["pending-id", {}]]) }
  const provider = { getClient: () => client, getSessionId: () => null, cancelTurn: () => true }
  const conversation = { provider, headers: { "x-opencode-session-id": "host" }, prompt: [] }
  const h: any = { tokens: { alpha: "A" }, wire: [{ client, method: "session/prompt", params: { sessionId: "pending-id" } }],
    conversation: () => conversation, step: async () => ({ calls: [{}] }), results() {},
    waitUntil: async (ready: () => boolean) => { expect(ready()).toBe(false); client.promptTokens.clear(); expect(ready()).toBe(true) },
    turn: async () => ({ text: "A" }), promptedSession: (c: any) => (Harness.prototype as any).promptedSession.call(h, c),
  }
  await expect(cases.find(item => item.name === "cancel-next")!.run(h)).resolves.toContain("Cancellation settled")
})

test("agent deletion accepts a late SDK mode failure even when load returned before it", async () => {
  const cwd = directory(), name = "owned", path = join(cwd, ".kiro", "agents", `${name}.json`)
  mkdirSync(join(cwd, ".kiro", "agents"), { recursive: true }); writeFileSync(path, "{}")
  const client = { start: async () => {}, createSession: async () => ({ sessionId: "own" }), getAgentName: () => name, loadSession: async () => {} }
  const h: any = { cwd, options: { engine: "v3" }, provider: () => ({ getClient: () => client }), conversation: () => ({}), step: async () => { throw new KiroModeError() } }
  await expect(cases.find(item => item.name === "agent-deleted")!.run(h)).resolves.toContain("failed closed before prompting")
})

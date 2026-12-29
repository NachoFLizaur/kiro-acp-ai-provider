import { afterEach, expect, spyOn, test } from "bun:test"
import * as cp from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { KIRO_NOT_LOGGED_IN_REASON, KiroACPError } from "../src/acp-client"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { resetAuthCache, verifyAuth, verifyAuthAsync } from "../src/kiro-auth"
import { failureFixture } from "./failure-fixtures"

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); resetAuthCache() })
function syncProbe() {
  const probe = spyOn(cp, "execFileSync").mockImplementation((_file, args, options) => {
    if (args?.includes("--version")) return "kiro-cli 3.10.2"
    return options?.env?.HOME === "isolated" ? '{"account":null}' : '{"accountType":"test"}'
  })
  cleanup.push(() => probe.mockRestore()); resetAuthCache()
  return probe
}

test("client timeout auth checks use provider env, not the default account", async () => {
  const probe = syncProbe()
  const h = failureFixture({ env: { HOME: "isolated" } }); cleanup.push(() => h.dispose())
  h.handle(m => m.method === "session/new")
  await h.client.start()
  await expect((h.client as any).sendRequest("session/new", {}, 1)).rejects.toMatchObject({ data: { reason: KIRO_NOT_LOGGED_IN_REASON } })
  expect(probe.mock.calls.at(-1)?.[2]?.env?.HOME).toBe("isolated")
})

test("a start timeout with a key in effect stays generic and runs no whoami", async () => {
  const probe = syncProbe()
  for (const [value, probed] of [["made-up-key-0123456789", false], ["", true], ["  ", true]] as const) {
    probe.mockClear(); resetAuthCache()
    const h = failureFixture({ env: { HOME: "isolated", KIRO_API_KEY: value } })
    try {
      h.handle(m => m.method === "session/new")
      await h.client.start()
      const error = await (h.client as any).sendRequest("session/new", {}, 1).catch((error: unknown) => error)
      expect(error.message).toContain(probed ? "Not logged in" : "Request timed out after 1ms: session/new")
      expect(error.data).toEqual(probed ? { reason: KIRO_NOT_LOGGED_IN_REASON } : undefined)
      expect(probe.mock.calls.length > 0).toBe(probed)
    } finally { await h.dispose() }
  }
})

async function streamError(marked: boolean, code = -32603, env: Record<string, string> = {}) {
  const h = failureFixture({ env: { HOME: "isolated", ...env } }); cleanup.push(() => h.dispose())
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code, message: "native failure", ...(marked ? { data: { reason: KIRO_NOT_LOGGED_IN_REASON, native: "kept" } } : {}) } }) + "\n"); return true
  })
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  const errors: unknown[] = []
  for await (const part of (await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })).stream) if (part.type === "error") errors.push(part.error)
  return errors[0]
}

test("generic stream errors probe the provider environment", async () => {
  const probe = syncProbe()
  expect(await streamError(false)).toMatchObject({ data: { reason: KIRO_NOT_LOGGED_IN_REASON } })
  expect(probe.mock.calls.at(-1)?.[2]?.env?.HOME).toBe("isolated")
})

test("an internal error with a key in effect keeps Kiro's own error and runs no whoami", async () => {
  const probe = syncProbe()
  const error = await streamError(false, -32603, { KIRO_API_KEY: "made-up-key-0123456789" })
  expect(error).toMatchObject({ message: "native failure", code: -32603 })
  expect((error as KiroACPError).data).toBeUndefined()
  expect(probe).not.toHaveBeenCalled()
  expect(await streamError(false, -32603, { KIRO_API_KEY: "" })).toMatchObject({ data: { reason: KIRO_NOT_LOGGED_IN_REASON } })
  expect(probe).toHaveBeenCalled()
})

for (const change of ["removed", "added"] as const)
  test(`whoami is asked about the account of the running process after the host's key was ${change}`, async () => {
    const key = "made-up-key-0123456789", previous = process.env.KIRO_API_KEY
    cleanup.push(() => { if (previous === undefined) delete process.env.KIRO_API_KEY; else process.env.KIRO_API_KEY = previous })
    const probe = spyOn(cp, "execFileSync").mockImplementation((_file, args, options) =>
      args?.includes("--version") ? "kiro-cli 3.10.2" : options?.env?.KIRO_API_KEY ? '{"accountType":"ApiKey"}' : '{"account":null}')
    cleanup.push(() => probe.mockRestore()); resetAuthCache()
    if (change === "removed") process.env.KIRO_API_KEY = key; else delete process.env.KIRO_API_KEY
    const h = failureFixture(); cleanup.push(() => h.dispose())
    h.handle((m, p) => {
      if (m.method !== "session/prompt") return
      p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "native failure" } }) + "\n"); return true
    })
    await h.client.start()
    if (change === "removed") delete process.env.KIRO_API_KEY; else process.env.KIRO_API_KEY = key

    const errors: any[] = []
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    for await (const part of (await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })).stream)
      if (part.type === "error") errors.push(part.error)
    h.handle(m => m.method === "session/new")
    errors.push(await (h.client as any).sendRequest("session/new", {}, 1).catch((error: unknown) => error))

    expect(errors.map(error => error.data?.reason)).toEqual(Array(2).fill(change === "added" ? KIRO_NOT_LOGGED_IN_REASON : undefined))
    expect(probe.mock.calls.length > 0).toBe(change === "added")
  })

test.each([-32603, -32000])("already-marked logout stream errors retain data and show login guidance without probing: %s", async (code) => {
  const probe = syncProbe()
  const error = await streamError(true, code)
  expect(error).toBeInstanceOf(KiroACPError)
  expect(error).toMatchObject({ message: "Not logged in. Run 'kiro-cli login' to authenticate.", code, data: { reason: KIRO_NOT_LOGGED_IN_REASON, native: "kept" } })
  expect(probe).not.toHaveBeenCalled()
})

test("sync environment memos share equivalent keys, expire, and evict after the bound", () => {
  const probe = syncProbe()
  verifyAuth({ env: { HOME: "isolated", OTHER: "x" } })
  verifyAuth({ env: { OTHER: "x", HOME: "isolated" } })
  expect(probe).toHaveBeenCalledTimes(2)
  const now = Date.now(); const clock = spyOn(Date, "now").mockReturnValue(now + 5001)
  cleanup.push(() => clock.mockRestore())
  verifyAuth({ env: { HOME: "isolated", OTHER: "x" } })
  expect(probe).toHaveBeenCalledTimes(4); clock.mockRestore()
  resetAuthCache(); probe.mockClear()
  for (let i = 0; i < 33; i++) verifyAuth({ env: { HOME: `account-${i}` } })
  verifyAuth({ env: { HOME: "account-32" } }); expect(probe).toHaveBeenCalledTimes(66)
  verifyAuth({ env: { HOME: "account-0" } }); expect(probe).toHaveBeenCalledTimes(68)
})

test("async env probes coalesce and share their memo with sync probes", async () => {
  const sync = spyOn(cp, "execFileSync").mockImplementation(() => { throw new Error("unexpected sync probe") })
  cleanup.push(() => sync.mockRestore())
  const probe = spyOn(cp, "execFile").mockImplementation(((_file: unknown, args: string[], options: { env?: Record<string, string> }, callback: Function) => {
    queueMicrotask(() => callback(null, args.includes("--version") ? "kiro-cli 3.10.2" : options.env?.HOME === "isolated" ? '{"account":null}' : '{"accountType":"test"}', ""))
    return undefined
  }) as typeof cp.execFile)
  cleanup.push(() => probe.mockRestore()); resetAuthCache()
  const result = await Promise.all([verifyAuthAsync({ env: { HOME: "isolated" } }), verifyAuthAsync({ env: { HOME: "isolated" } })])
  expect(result.map(value => value.authenticated)).toEqual([false, false])
  expect(probe).toHaveBeenCalledTimes(2)
  expect(verifyAuth({ env: { HOME: "isolated" } }).authenticated).toBe(false)
  await verifyAuthAsync({ env: { HOME: "isolated" }, fresh: true })
  expect(probe).toHaveBeenCalledTimes(4)
})

test("token refresh hints use env.HOME without reading token contents for auth", () => {
  syncProbe()
  const home = mkdtempSync(join(tmpdir(), "auth-home-")); cleanup.push(() => rmSync(home, { recursive: true, force: true }))
  const path = join(home, ".aws", "sso", "cache", "kiro-auth-token.json")
  mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, "not credentials")
  expect(verifyAuth({ env: { HOME: home } }).tokenPath).toBe(path)
})

import { afterEach, expect, spyOn, test } from "bun:test"
import * as cp from "node:child_process"
import { isKiroNotLoggedInError, KIRO_NOT_LOGGED_IN_REASON } from "../src/acp-client"
import { verifyAuth, resetAuthCache } from "../src/kiro-auth"
import { failureFixture } from "./failure-fixtures"
const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); resetAuthCache() })
test.each(["initialize", "session/new", "session/prompt"])("authentication-required %s replies carry the logout marker", async (stage) => {
  const h = failureFixture(); cleanup.push(() => h.dispose())
  h.handle((m, p) => { if (m.method !== stage) return; p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "Authentication required. Not logged in. Set KIRO_API_KEY or run `kiro-cli login`." } }) + "\n"); return true })
  const error = await (async () => { await h.client.start(); if (stage === "session/new") return h.client.createSession(); return h.client.prompt({ sessionId: "s", prompt: [], onUpdate() {} }) })().catch((e) => e)
  expect(error.data?.reason).toBe(KIRO_NOT_LOGGED_IN_REASON)
  expect(isKiroNotLoggedInError({ message: error.message })).toBe(true)
})
test("auth probes use their supplied environment without sharing the default memo", () => {
  const spy = spyOn(cp, "execFileSync").mockImplementation((_file, args, options: any) => {
    if (args?.includes("--version")) return "kiro-cli 3.10.2" as any
    return (options?.env?.HOME === "isolated" ? "Not logged in" : '{"accountType":"IamIdentityCenter"}') as any
  })
  cleanup.push(() => spy.mockRestore())
  resetAuthCache(); expect(verifyAuth().authenticated).toBe(true)
  expect(verifyAuth({ env: { HOME: "isolated" } }).authenticated).toBe(false)
  expect(spy.mock.calls.at(-1)?.[2]?.env?.HOME).toBe("isolated")
})

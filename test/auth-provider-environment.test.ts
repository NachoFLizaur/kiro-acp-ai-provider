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
test.each([
  ["Authentication required for the remote tool", false],
  ["Not logged in to the package registry", false],
  ["Authentication required. Not logged in.", true],
  ["Not logged in. Run 'kiro-cli login' to authenticate.", true],
  ["Kiro does not appear logged in", true],
])("prompt logout tagging uses only recognized phrases: %s", async (message, loggedOut) => {
  const h = failureFixture(); cleanup.push(() => h.dispose())
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message, data: { native: "kept" } } }) + "\n")
    return true
  })
  await h.client.start()
  const error = await h.client.prompt({ sessionId: "s", prompt: [], onUpdate() {} }).catch(error => error)
  expect(error.message).toBe(message)
  expect(error.data.native).toBe("kept")
  expect(error.data.reason).toBe(loggedOut ? KIRO_NOT_LOGGED_IN_REASON : undefined)
  expect(isKiroNotLoggedInError(error)).toBe(loggedOut)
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

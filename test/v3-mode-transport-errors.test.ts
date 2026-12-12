import { afterEach, expect, spyOn } from "bun:test"
import { virtualTest as test } from "./v3-virtual-time"
import { KiroACPError, KiroACPConnectionError, KIRO_SESSION_RESTORE_REASON } from "../src/index"
import { KiroSessionRestoreError } from "../src/kiro-engine"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn() })
function harness() {
  const h = v3Harness(); cleanup.push(() => h.dispose())
  h.handle((m, p) => {
    if (m.method !== "session/load") return
    p.reply(m.id, { modes: { currentModeId: "vibe" }, configOptions: v3ConfigOptions() }); return true
  })
  return h
}

for (const error of [new KiroACPConnectionError("connection lost"), new KiroACPError("Timed out waiting for session/set_mode", -1)]) {
  test(`mode restoration preserves ${error.message}`, async () => {
    const h = harness(); await h.client.start()
    const original = Reflect.get(h.client, "sendRequest")
    const send = spyOn(h.client as any, "sendRequest").mockImplementation((method, ...args) => method === "session/set_mode" ? Promise.reject(error) : original.call(h.client, method, ...args))
    cleanup.push(() => send.mockRestore())
    await expect(h.client.loadSession("saved")).rejects.toBe(error)
    expect(h.client.canRecoverSessionLoad(error, "saved")).toBe(!(error instanceof KiroACPConnectionError))
  })
}

test("only an explicit wrong mode produces a recoverable structured restore error", async () => {
  const h = harness(); await h.client.start()
  const original = Reflect.get(h.client, "sendRequest")
  const send = spyOn(h.client as any, "sendRequest").mockImplementation((method, ...args) => method === "session/set_mode" ? Promise.resolve({ modes: { currentModeId: "vibe" } }) : original.call(h.client, method, ...args))
  cleanup.push(() => send.mockRestore())
  const error = await h.client.loadSession("saved").catch(error => error)
  expect(error).toBeInstanceOf(KiroSessionRestoreError)
  expect(error).toBeInstanceOf(KiroACPError)
  expect(error.data.reason).toBe(KIRO_SESSION_RESTORE_REASON)
  expect(h.client.canRecoverSessionLoad(error, "saved")).toBe(true)
})

test("an absent confirmation times out without becoming an explicit mismatch", async () => {
  const h = harness(); await h.client.start()
  const originalSend = Reflect.get(h.client, "sendRequest")
  const send = spyOn(h.client as any, "sendRequest").mockImplementation((method, ...args) => method === "session/set_mode" ? Promise.resolve({}) : originalSend.call(h.client, method, ...args))
  cleanup.push(() => send.mockRestore())
  const error = await h.client.loadSession("saved").catch(error => error)
  expect(error).toBeInstanceOf(KiroACPError)
  expect(error).not.toBeInstanceOf(KiroSessionRestoreError)
  expect(h.client.canRecoverSessionLoad(error, "saved")).toBe(true)
})

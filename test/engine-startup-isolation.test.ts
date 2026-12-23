import { expect, test } from "bun:test"
import { ACPClient } from "../src/acp-client"
import { checkEngineCompatibility, resetEngineCompatibility } from "../src/engine-selection"
import { KiroV3CompatibilityError } from "../src/kiro-engine"
import { v3Harness } from "./v3-fixtures"

test("clients starting together do not share the first one's transient failure", async () => {
  resetEngineCompatibility()
  const ran: string[] = [], check = (name: string, error?: Error) => async () => { ran.push(name); if (error) throw error }
  const results = await Promise.allSettled([
    checkEngineCompatibility("binary", check("first", new Error("first failed"))),
    checkEngineCompatibility("binary", check("second", new Error("second failed"))),
    checkEngineCompatibility("binary", check("third")),
    checkEngineCompatibility("binary", check("fourth"))
  ])
  expect(results.map(result => result.status === "rejected" ? result.reason.message : "started")).toEqual(["first failed", "second failed", "started", "started"])
  expect(ran).toEqual(["first", "second", "third"])
})

test("clients starting together still share one compatibility refusal", async () => {
  resetEngineCompatibility()
  let checks = 0
  const check = async () => { checks++; throw new KiroV3CompatibilityError("inline agent ignored") }
  for (const result of await Promise.allSettled([1, 2, 3].map(() => checkEngineCompatibility("binary", check))))
    expect(result.status === "rejected" && result.reason).toBeInstanceOf(KiroV3CompatibilityError)
  expect(checks).toBe(1)
})

test("a client with its own environment starts although one beside it is not logged in", async () => {
  const h = v3Harness({ env: { KIRO_TEST_ACCOUNT: "none" } }), other = new ACPClient({ ...h.client.getOptions(), env: { KIRO_TEST_ACCOUNT: "valid" } })
  h.handle((message, proc) => {
    const env = h.spawn.mock.calls[h.processes.indexOf(proc)]![2]!.env!
    if (message.method !== "initialize" || env.KIRO_TEST_ACCOUNT === "valid") return
    proc.reply(message.id, { protocolVersion: 1, agentCapabilities: { loadSession: false, auth: {}, sessionCapabilities: {} }, authMethods: [{ id: "kiro-login" }] })
    return true
  })
  try {
    const [refused, started] = await Promise.allSettled([h.client.start(), other.start()])
    expect(refused.status).toBe("rejected")
    expect(started.status === "rejected" ? started.reason : "started").toBe("started")
    expect(other.isRunning()).toBe(true)
  } finally { await other.stop(); await h.dispose() }
})

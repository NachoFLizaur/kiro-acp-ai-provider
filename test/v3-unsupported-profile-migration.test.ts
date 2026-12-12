import { expect } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { KiroACPError, KIRO_PROFILE_MIGRATION_REASON } from "../src/index"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"
import { virtualTest as test } from "./v3-virtual-time"

for (const [field, value] of [
  ["permissions", { rules: [{ capability: "fs_read", match: ["./**"], effect: "allow", revision: 5 }] }],
  ["hooks", { futureMigration: true }],
] as const) test(`repeated unsupported ${field} migration errors after one retry without sticking`, async () => {
  const h = v3Harness()
  let attempts = 0, unsupported = true
  const timers: Array<ReturnType<typeof setTimeout>> = []
  h.handle((m, p) => {
    if (m.method !== "session/new") return
    attempts++
    if (unsupported) {
      const path = join(h.cwd, ".kiro", "agents", `${h.client.getAgentName()}.json`)
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), kiroUpgrade: { revision: 5 }, [field]: value }))
    }
    p.reply(m.id, { sessionId: `migration-${attempts}`, modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions() })
    timers.push(setTimeout(() => p.notify("_kiro/policy/changed", {}), 1))
    return true
  })
  try {
    await h.client.start()
    const error = await h.client.createSession().catch(error => error)
    expect(KIRO_PROFILE_MIGRATION_REASON).toBe("agent-profile-migration-unsupported")
    expect(error).toBeInstanceOf(KiroACPError)
    expect(error.data).toMatchObject({ reason: KIRO_PROFILE_MIGRATION_REASON, field, value })
    expect(error.message).toContain(field)
    expect(error.message).toContain(JSON.stringify(value))
    expect(error.message).toContain("kiro-cli version's agent-file migration is not supported yet")
    expect(attempts).toBe(2)
    expect(Reflect.get(h.client, "sessionSafety").size).toBe(0)
    unsupported = false
    const fresh = await h.client.createSession()
    expect(attempts).toBe(3)
    expect(h.client.sessionUsable(fresh.sessionId, "tool")).toBe(true)
  } finally { for (const timer of timers) clearTimeout(timer); await h.dispose() }
})

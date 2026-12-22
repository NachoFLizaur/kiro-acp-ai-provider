import { expect, test } from "bun:test"
import { getQuota } from "../src/kiro-quota"
import { v3Harness } from "./v3-fixtures"

test("turn credits are not reported as session credits before the first session usage", async () => {
  const h = v3Harness({ agent: undefined })
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    const info = (kiro: Record<string, unknown>) =>
      h.processes[0]!.notify("session/update", { sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro } } })
    h.handle((m, p) => {
      if (m.method !== "session/prompt") return
      info({ kind: "turn_completion", promptTurnSummaries: [{ unit: "credit", usage: 0.75 }] })
      p.reply(m.id, { stopReason: "end_turn" })
      return true
    })
    await h.client.prompt({ sessionId, prompt: [], onUpdate() {} })
    expect(h.client.getMetadata(sessionId)?.meteringUsage?.[0]?.value).toBe(0.75)
    expect(await getQuota({ client: h.client })).toMatchObject({ sessionCredits: 0, metering: undefined })
    info({ kind: "session_usage", credits: [{ unit: "credit", usage: 4 }] })
    expect((await getQuota({ client: h.client })).sessionCredits).toBe(4)
  } finally { await h.dispose() }
})

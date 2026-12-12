import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { v3Harness } from "./v3-fixtures"

test("client diagnostics share one optional debug-file writer", () => {
  const source = readFileSync(new URL("../src/acp-client.ts", import.meta.url), "utf8")
  expect(source.match(/process\.env\.KIRO_ACP_DEBUG_FILE/g)).toHaveLength(1)
})

test("protocol diagnostics retain JSONL output and tolerate write failures", async () => {
  const h = v3Harness()
  const previous = process.env.KIRO_ACP_DEBUG_FILE
  const path = join(h.cwd, "debug.jsonl")
  process.env.KIRO_ACP_DEBUG_FILE = path
  h.handle((m, p) => {
    if (m.method !== "session/set_mode") return
    p.reply(m.id, { currentModeId: "vibe" })
    return true
  })
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    h.processes[0]!.notify("session/update", { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: null } })
    expect(h.client.sessionUsable(sessionId, "prompt")).toBe(false)
    const records = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line))
    expect(records.some(record => record.protocol === "invalid-notification")).toBe(true)
    process.env.KIRO_ACP_DEBUG_FILE = h.cwd
    const fresh = await h.client.createSession()
    h.processes[0]!.notify("session/update", { sessionId: fresh.sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: null } })
    expect(h.client.sessionUsable(fresh.sessionId, "prompt")).toBe(false)
  } finally {
    if (previous === undefined) delete process.env.KIRO_ACP_DEBUG_FILE
    else process.env.KIRO_ACP_DEBUG_FILE = previous
    await h.dispose()
  }
})

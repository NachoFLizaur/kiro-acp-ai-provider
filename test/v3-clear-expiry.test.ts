import { expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { createKiroAcp } from "../src/kiro-acp-provider"
import { getSessionFilePath, loadClearBoundary, loadPersistedSession, loadPromptCancellation, loadPromptHashes, persistPromptHashes, persistSession } from "../src/session-storage"
import { v3Harness } from "./v3-fixtures"

const tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]
const headers = { "x-session-affinity": "conversation" }
const user = (text: string): any => ({ role: "user", content: [{ type: "text", text }] })
const answer = (text: string): any => ({ role: "assistant", content: [{ type: "text", text }] })

function expire(cwd: string) {
  const path = getSessionFilePath(cwd, "conversation")
  for (const file of [path, path.replace(/\.json$/, ".prompt.json")]) {
    const data = JSON.parse(readFileSync(file, "utf8"))
    writeFileSync(file, JSON.stringify({ ...data, lastUsed: Date.now() - 25 * 60 * 60 * 1000 }))
  }
}

test("turns said after a clear survive a day of inactivity and turns before it never return", async () => {
  const h = v3Harness(), providers: Array<ReturnType<typeof createKiroAcp>> = []
  const ask = async (prompt: any[]) => {
    const provider = createKiroAcp({ cwd: h.cwd, engine: "v3", agent: "code", stall: { afterMs: 0 } })
    providers.push(provider)
    const result = await provider("model").doStream({ tools, headers, prompt })
    for await (const part of result.stream) expect(part.type).not.toBe("error")
    return { provider, body: result.request?.body as string }
  }
  try {
    const { provider } = await ask([user("BEFORE CLEAR")])
    await provider.getClient().executeCommand(loadPersistedSession(h.cwd, "conversation")!.kiroSessionId, "clear")
    const history = [user("BEFORE CLEAR"), answer("OLD ANSWER"), user("AFTER CLEAR")]
    for await (const _ of (await provider("model").doStream({ tools, headers, prompt: history })).stream) {}
    for (const round of [1, 2]) {
      await providers.at(-1)!.shutdown()
      expire(h.cwd)
      history.push(answer(`ANSWER ${round}`), user(`QUESTION ${round}`))
      const { body } = await ask(history)
      expect(body).toContain("AFTER CLEAR")
      for (let said = 1; said <= round; said++) expect(body).toContain(`ANSWER ${said}`)
      expect(body).toContain(`QUESTION ${round}`)
      expect(body).not.toContain("BEFORE CLEAR")
      expect(body).not.toContain("OLD ANSWER")
    }
  } finally { for (const provider of providers) await provider.shutdown(); await h.dispose() }
})

test("a fingerprint refresh after a day keeps the clear boundary and drops all other saved evidence", async () => {
  const h = v3Harness(), cwd = h.cwd
  try {
    const prefix = ["a".repeat(40)], start = "b".repeat(40), path = getSessionFilePath(cwd, "conversation").replace(/\.json$/, ".prompt.json")
    persistSession(cwd, "saved", "conversation", "agent", "v3")
    persistPromptHashes(cwd, "conversation", ["old"], "saved")
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), cleared: true, clearPrefix: prefix, clearStart: start }))
    expect(loadPromptCancellation(cwd, "conversation", ["old"])).toBe(true)
    expire(cwd)
    expect(loadClearBoundary(cwd, "conversation")).toEqual({ prefix, start })
    expect(loadPersistedSession(cwd, "conversation")).toBeNull()
    expect(loadPromptHashes(cwd, "conversation")).toBeNull()
    expect(loadPromptCancellation(cwd, "conversation", ["old"])).toBe(false)
    persistPromptHashes(cwd, "conversation", ["new"])
    expect(loadClearBoundary(cwd, "conversation")).toEqual({ prefix, start })
    expect(loadPromptHashes(cwd, "conversation")).toEqual(["new"])
    expect(loadPromptCancellation(cwd, "conversation", ["new"])).toBe(false)
  } finally { await h.dispose() }
})

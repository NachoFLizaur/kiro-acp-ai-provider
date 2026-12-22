import { expect, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { clearPersistedSession, loadClearBoundary, loadPersistedSession, persistClearPrefix, persistSession } from "../src/session-storage"
import { v3Harness } from "./v3-fixtures"

const headers = { "x-session-affinity": "conversation" }
const user = (text: string): any => ({ role: "user", content: [{ type: "text", text }] })
const answer = (text: string): any => ({ role: "assistant", content: [{ type: "text", text }] })

test("a clear boundary saved without message fingerprints outlives the session record", async () => {
  const h = v3Harness(), boundary = { prefix: ["a".repeat(40)], start: "b".repeat(40) }
  try {
    persistSession(h.cwd, "saved", "conversation", "agent", "v3")
    persistClearPrefix(h.cwd, "conversation", "saved", boundary)
    clearPersistedSession(h.cwd, "conversation")
    expect(loadClearBoundary(h.cwd, "conversation")).toEqual(boundary)
    persistClearPrefix(h.cwd, "unrelated", "saved", boundary)
    expect(loadClearBoundary(h.cwd, "unrelated")).toBeUndefined()
  } finally { await h.dispose() }
})

test("a directly built model keeps a configured session's clear after that session is lost", async () => {
  const h = v3Harness()
  let clone: ReturnType<typeof h.client.clone> | undefined
  try {
    await h.client.start()
    const previous = (await h.client.createSession()).sessionId
    await h.client.executeCommand(previous, "clear")
    const history = [user("BEFORE CLEAR"), answer("OLD ANSWER"), user("AFTER CLEAR")]
    const model = new KiroACPLanguageModel("model", { client: h.client, sessionId: previous, stall: { afterMs: 0 } })
    for await (const _ of (await model.doStream({ headers, prompt: history })).stream) {}
    const current = loadPersistedSession(h.cwd, "conversation")!.kiroSessionId
    await h.client.closeSession(current)
    expect(loadPersistedSession(h.cwd, "conversation")).toBeNull()
    await h.client.stop()
    clone = h.client.clone()
    history.push(answer("NEW ANSWER"), user("NEXT"))
    const result = await new KiroACPLanguageModel("model", { client: clone, stall: { afterMs: 0 } }).doStream({ headers, prompt: history })
    for await (const _ of result.stream) {}
    expect(result.request?.body).toContain("AFTER CLEAR")
    expect(result.request?.body).toContain("NEXT")
    expect(result.request?.body).not.toContain("BEFORE CLEAR")
  } finally { await clone?.stop(); await h.dispose() }
})

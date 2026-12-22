import { expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { ACPClient } from "../src/acp-client"
import { hashPromptMessages } from "../src/session-affinity"
import { getSessionFilePath, loadClearBoundary, loadPersistedSession, persistClearPrefix } from "../src/session-storage"
import { affinity, assistant, sessionFixture, turn, user } from "./session-choice-fixture"

const prompt = [user("OLD"), assistant("OLD ANSWER"), user("NEW"), assistant("NEW ANSWER"), user("NEXT")]
const hashes = hashPromptMessages(prompt), boundary = { prefix: hashes.slice(0, 2), start: hashes[2] }

function edit(cwd: string, change: (data: any) => any, files = [".json", ".prompt.json"]) {
  for (const suffix of files) {
    const path = getSessionFilePath(cwd, "chat").replace(/\.json$/, suffix)
    writeFileSync(path, JSON.stringify(change(JSON.parse(readFileSync(path, "utf8")))))
  }
}
const expire = (cwd: string) => edit(cwd, data => ({ ...data, lastUsed: Date.now() - 25 * 60 * 60 * 1000 }))
const forgetOwner = (cwd: string) => edit(cwd, ({ clearOwners: _owners, ...data }) => data, [".prompt.json"])

for (const marker of ["owned by another session", "without an owner"] as const) test(`an expired clear ${marker} does not act on the explicit session`, async () => {
  const h = sessionFixture("v3")
  try {
    h.save("session-B", "chat")
    persistClearPrefix(h.cwd, "chat", "session-B", boundary)
    if (marker === "without an owner") forgetOwner(h.cwd)
    expire(h.cwd)
    expect((await turn(h.model({ sessionId: "session-A" }), { headers: affinity("chat"), prompt })).error).toBeUndefined()
    expect(h.log()).toEqual(["load:session-A", "prompt:session-A"])
    expect(h.client.getClearPrefix("session-A")).toBeUndefined()
    expect(loadClearBoundary(h.cwd, "chat")).toBeUndefined()
    expect(loadPersistedSession(h.cwd, "chat")?.cleared).toBeUndefined()
  } finally { await h.dispose() }
})

test("an expired clear without an owner still applies when no explicit session is configured", async () => {
  const h = sessionFixture("v3")
  try {
    h.save("saved", "chat")
    persistClearPrefix(h.cwd, "chat", "saved", boundary)
    forgetOwner(h.cwd)
    expire(h.cwd)
    const { body } = await turn(h.model(), { headers: affinity("chat"), prompt })
    expect(body).toContain("NEW ANSWER")
    expect(body).not.toContain("OLD")
  } finally { await h.dispose() }
})

for (const configured of ["replaced", "current"] as const) test(`an expired clear applies to the explicit session it belongs to, ${configured} id`, async () => {
  const h = sessionFixture("v3")
  let clone: ACPClient | undefined
  try {
    await turn(h.model({ sessionId: "explicit" }), { headers: affinity("chat"), prompt: [user("OLD")] })
    const cleared = (await h.client.executeCommand("explicit", "clear")).data!.sessionId as string
    await turn(h.model({ sessionId: "explicit" }), { headers: affinity("chat"), prompt: prompt.slice(0, 3) })
    await h.client.stop()
    expire(h.cwd)
    clone = h.client.clone()
    const sessionId = configured === "replaced" ? "explicit" : cleared
    h.handle((m, p) => {
      if (m.method !== "session/load") return
      p.error(m.id, -32000, "Session not found"); return true
    })
    const { error, body } = await turn(h.model({ client: clone, sessionId }), { headers: affinity("chat"), prompt })
    expect(error).toBeUndefined()
    expect(body).toContain("NEW ANSWER")
    expect(body).not.toContain("OLD")
  } finally { await clone?.stop(); await h.dispose() }
})

import { expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import { inlineAgentId } from "../src/kiro-engine"
import {
  getSessionFilePath, loadPersistedSession, loadPromptHashes, loadReplacement, persistPromptHashes, persistReplacement
} from "../src/session-storage"
import { affinity, sessionFixture, turn, user } from "./session-choice-fixture"

const recordName = (explicit: string) => `~${createHash("sha256").update(explicit).digest("hex").slice(0, 32)}.json`

for (const length of [221, 228, 231]) test(`clear moves a saved conversation whose id has ${length} characters`, async () => {
  const h = sessionFixture("v3"), id = "l".repeat(length), path = join(dirname(getSessionFilePath(h.cwd)), `${id}.json`)
  try {
    fs.mkdirSync(dirname(path), { recursive: true })
    fs.writeFileSync(path, JSON.stringify({
      kiroSessionId: "previous", lastUsed: Date.now(), engine: "v3", affinityId: id, agentName: inlineAgentId(h.client.getOptions())
    }))
    await turn(h.model(), { headers: affinity(id), prompt: [user("one")] })
    const result: any = await h.client.executeCommand("previous", "clear")
    expect(result.success).toBe(true)
    expect(loadPersistedSession(h.cwd, id)?.kiroSessionId).toBe(result.data.sessionId)
  } finally { await h.dispose() }
})

for (const failing of [1, 2]) test(`an undone clear keeps the message fingerprints when write ${failing} fails`, async () => {
  const h = sessionFixture("v3"), rename = fs.renameSync
  let writes: ReturnType<typeof spyOn> | undefined
  try {
    await turn(h.model(), { headers: affinity("chat"), prompt: [user("one")] })
    persistPromptHashes(h.cwd, "chat", ["hash"])
    const session = loadPersistedSession(h.cwd, "chat")!.kiroSessionId
    let count = 0
    writes = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to).endsWith(".prompt.json") && ++count === failing) throw new Error("disk full")
      rename(from, to)
    })
    expect((await h.client.executeCommand(session, "clear")).success).toBe(false)
    writes.mockRestore()
    expect(loadPersistedSession(h.cwd, "chat")?.kiroSessionId).toBe(session)
    expect(loadPromptHashes(h.cwd, "chat")).toEqual(["hash"])
  } finally { writes?.mockRestore(); await h.dispose() }
})

test("clear fails when the first record of an explicit session cannot be saved", async () => {
  const h = sessionFixture("v3"), rename = fs.renameSync, name = recordName("explicit")
  const writes = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (String(to).endsWith(name)) throw new Error("disk full")
    rename(from, to)
  })
  try {
    await turn(h.model({ sessionId: "explicit" }), { prompt: [user("one")] })
    const result = await h.client.executeCommand("explicit", "clear")
    writes.mockRestore()
    expect(result.success).toBe(false)
    expect(result.message).toContain("explicit")
    expect(h.client.getSessionReplacement("explicit")).toBe("explicit")
    expect((await h.client.executeCommand("explicit", "clear")).success).toBe(true)
  } finally { writes.mockRestore(); await h.dispose() }
})

test("clear leaves the record of an explicit session that a misnamed file points to", async () => {
  const h = sessionFixture("v3")
  try {
    await turn(h.model({ sessionId: "explicit" }), { prompt: [user("one")] })
    persistReplacement(h.cwd, "victim", { kiroSessionId: "its own", engine: "v3" })
    const forged = join(dirname(getSessionFilePath(h.cwd)), `~${"0".repeat(32)}.json`)
    fs.writeFileSync(forged, JSON.stringify({ kiroSessionId: "explicit", engine: "v3", supersededSessionId: "victim" }))
    expect((await h.client.executeCommand("explicit", "clear")).success).toBe(true)
    expect(loadReplacement(h.cwd, "victim")?.kiroSessionId).toBe("its own")
    expect(loadReplacement(h.cwd, "explicit")?.cleared).toBe(true)
  } finally { await h.dispose() }
})

test("clear of an explicit session leaves a record that already points to a newer session", async () => {
  const h = sessionFixture("v3")
  try {
    await turn(h.model({ sessionId: "explicit" }), { prompt: [user("one")] })
    persistReplacement(h.cwd, "explicit", { kiroSessionId: "newer", engine: "v3" })
    expect((await h.client.executeCommand("explicit", "clear")).success).toBe(true)
    expect(loadReplacement(h.cwd, "explicit")).toMatchObject({ kiroSessionId: "newer" })
  } finally { await h.dispose() }
})

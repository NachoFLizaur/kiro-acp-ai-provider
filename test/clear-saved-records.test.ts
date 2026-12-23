import { expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { dirname } from "node:path"
import {
  getSessionFilePath, loadClearBoundary, loadPersistedSession, loadPromptHashes, persistPromptHashes, persistSession
} from "../src/session-storage"
import { affinity, sessionFixture, turn, user } from "./session-choice-fixture"

const headers = affinity("chat"), day = 24 * 60 * 60

/** One conversation with a saved session. */
async function savedConversation() {
  const h = sessionFixture("v3")
  await turn(h.model(), { headers, prompt: [user("one")] })
  const session = loadPersistedSession(h.cwd, "chat")!.kiroSessionId
  return {
    ...h, session,
    write: (id: string, text: string) => fs.writeFileSync(getSessionFilePath(h.cwd, id), text, { mode: 0o600 }),
    clear: () => h.client.executeCommand(session, "clear"),
  }
}

test("clear fails for a known conversation whose saved record holds no session", async () => {
  const h = await savedConversation()
  try {
    for (const text of ["null", "[]", "{}", "7"]) {
      h.write("chat", text)
      const result = await h.clear()
      expect(result.success).toBe(false)
      expect(result.message.match(/chat/g)).toHaveLength(1)
    }
  } finally { await h.dispose() }
})

for (const [name, text] of [["cut off", "{\"kiroSess"], ["no session record", "null"]] as const)
  test(`clear names a saved record that this client never used and that is ${name}`, async () => {
    const h = await savedConversation()
    try {
      h.write("other", text)
      const result = await h.clear()
      expect(result.success).toBe(false)
      expect(result.message).toContain("other")
      const moved = loadPersistedSession(h.cwd, "chat")!.kiroSessionId
      expect(moved).not.toBe(h.session)
      expect(result.message).toContain(`now on session ${moved}: chat`)
    } finally { await h.dispose() }
  })

test("clear succeeds beside healthy records of other conversations and damaged ones that have expired", async () => {
  const h = await savedConversation()
  try {
    persistSession(h.cwd, "elsewhere", "other", "agent", "v3")
    persistSession(h.cwd, "legacy", "older", "code", "v2")
    h.write("mixed_name", JSON.stringify({ kiroSessionId: "unowned", lastUsed: Date.now() }))
    h.write("damaged", "{")
    const expired = Date.now() / 1000 - day - 60
    fs.utimesSync(getSessionFilePath(h.cwd, "damaged"), expired, expired)
    expect((await h.clear()).success).toBe(true)
    expect(loadPersistedSession(h.cwd, "other")?.kiroSessionId).toBe("elsewhere")
  } finally { await h.dispose() }
})

test("clear fails when the saved conversations cannot be listed", async () => {
  const h = await savedConversation(), directory = dirname(getSessionFilePath(h.cwd)), list = fs.readdirSync
  const listing = spyOn(fs, "readdirSync").mockImplementation(((path: any, ...args: any[]) => {
    if (path === directory) throw Object.assign(new Error("denied"), { code: "EACCES" })
    return Reflect.apply(list, fs, [path, ...args])
  }) as any)
  try {
    const result = await h.clear()
    expect(result.success).toBe(false)
    expect(result.message).toContain(directory)
  } finally { listing.mockRestore(); await h.dispose() }
})

for (const failing of [1, 2]) test(`clear fails and changes no mapping when write ${failing} of its marker fails`, async () => {
  const h = await savedConversation(), rename = fs.renameSync
  persistPromptHashes(h.cwd, "chat", ["hash"])
  let markers = 0
  const writes = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (String(to).endsWith(".prompt.json") && ++markers >= failing) throw new Error("disk full")
    rename(from, to)
  })
  try {
    const before = fs.readFileSync(getSessionFilePath(h.cwd, "chat"), "utf8")
    const result = await h.clear()
    writes.mockRestore()
    expect(result.success).toBe(false)
    expect(result.message).toContain("chat")
    expect(fs.readFileSync(getSessionFilePath(h.cwd, "chat"), "utf8")).toBe(before)
    expect(h.client.getSessionReplacement(h.session)).toBe(h.session)
    expect(loadClearBoundary(h.cwd, "chat")).toBeUndefined()
    expect((await h.clear()).success).toBe(true)
    expect(loadClearBoundary(h.cwd, "chat")).toBeDefined()
    expect(loadPromptHashes(h.cwd, "chat")).toEqual([])
  } finally { writes.mockRestore(); await h.dispose() }
})

import { expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { ACPClient } from "../src/acp-client"
import { getSessionFilePath } from "../src/session-storage"
import { affinity, assistant, sessionFixture, turn, user } from "./session-choice-fixture"

const history = [user("BEFORE CLEAR"), assistant("OLD ANSWER"), user("AFTER CLEAR"), assistant("NEW ANSWER"), user("NEXT")]

/** Use an explicit session, clear it unless told otherwise, and return a new client a day later. */
async function dayLater(clears: number, change = (data: any) => data) {
  const h = sessionFixture("v3"), headers = affinity("chat"), first = h.model({ sessionId: "explicit" })
  await turn(first, { headers, prompt: history.slice(0, 1) })
  for (let i = 0; i < clears; i++) await h.client.executeCommand("explicit", "clear")
  await turn(first, { headers, prompt: history.slice(0, 3) })
  await h.client.stop()
  const path = getSessionFilePath(h.cwd, "chat")
  for (const file of [path, path.replace(/\.json$/, ".prompt.json")]) {
    let data: any
    try { data = JSON.parse(readFileSync(file, "utf8")) } catch { continue }
    writeFileSync(file, JSON.stringify(change({ ...data, lastUsed: Date.now() - 25 * 60 * 60 * 1000 })))
  }
  const client: ACPClient = h.client.clone(), seen = h.log().length
  return {
    headers,
    ask: (prompt: any[]) => turn(h.model({ client, sessionId: "explicit" }), { headers, prompt }),
    log: () => h.log().slice(seen),
    async dispose() { await client.stop(); await h.dispose() },
  }
}

for (const clears of [1, 2]) test(`an explicit session cleared ${clears} time(s) does not return after its record expired`, async () => {
  const h = await dayLater(clears)
  try {
    const first = await h.ask(history)
    expect(first.error).toBeUndefined()
    expect(h.log().filter(entry => entry.startsWith("load"))).toEqual([])
    for (const text of ["AFTER CLEAR", "NEW ANSWER", "NEXT"]) expect(first.body).toContain(text)
    for (const text of ["BEFORE CLEAR", "OLD ANSWER"]) expect(first.body).not.toContain(text)
    const second = await h.ask([...history, assistant("ANSWER"), user("AGAIN")])
    expect(second.error).toBeUndefined()
    expect(second.body).toBe("AGAIN")
    const [created, one, two] = h.log()
    expect(created).toBe("new")
    expect(two).toBe(one)
    expect(h.log()).toHaveLength(3)
  } finally { await h.dispose() }
})

for (const [name, clears, change] of [
  ["was never cleared", 0, undefined],
  ["has only a clear that does not name it", 1, ({ clearOwners: _owners, clearReplaced: _replaced, ...data }: any) => data],
] as const) test(`an explicit session that ${name} is still loaded after a day`, async () => {
  const h = await dayLater(clears, change)
  try {
    expect((await h.ask(history)).error).toBeUndefined()
    expect(h.log()).toEqual(["load:explicit", "prompt:explicit"])
  } finally { await h.dispose() }
})

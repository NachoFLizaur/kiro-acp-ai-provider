import { expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { affinity, sessionFixture, turn, user } from "./session-choice-fixture"

test("two conversations starting on one explicit session leave it usable", async () => {
  const h = sessionFixture("v3")
  try {
    const model = h.model({ sessionId: "explicit" })
    const ask = (id: string) => turn(model, { headers: affinity(id), prompt: [user(id)] })
    const [one, two] = await Promise.all([ask("one"), ask("two")])
    expect(one.error).toBeUndefined()
    if (two.error) expect(two.error.message).toBe("Prompt already in progress")
    expect(h.log().filter(entry => !entry.startsWith("prompt"))).toEqual(["load:explicit"])
    expect(existsSync(h.client.getSessionToolsFilePath("explicit")!)).toBe(true)
    for (const id of ["one", "two"]) expect((await ask(id)).error).toBeUndefined()
    expect(new Set(h.prompts().map(m => m.params.sessionId))).toEqual(new Set(["explicit"]))
  } finally { await h.dispose() }
})

test("a second conversation waits for the explicit session's set-up", async () => {
  const h = sessionFixture("v3"), model = h.model({ sessionId: "explicit" })
  let release!: () => void, enter!: () => void, entries = 0
  const gate = new Promise<void>(resolve => { release = resolve }), entered = new Promise<void>(resolve => { enter = resolve })
  Reflect.set(model, "ensureEffort", async () => { entries++; enter(); await gate })
  try {
    const one = turn(model, { headers: affinity("one"), prompt: [user("one")] })
    await entered
    const path = h.client.getSessionToolsFilePath("explicit")!, before = readFileSync(path, "utf8")
    const two = turn(model, { headers: affinity("two"), prompt: [user("two")] })
    await new Promise<void>(resolve => setTimeout(resolve, 10))
    expect(entries).toBe(1)
    expect(readFileSync(path, "utf8")).toBe(before)
    release()
    expect((await one).error).toBeUndefined()
    await two
  } finally { release(); await h.dispose() }
})

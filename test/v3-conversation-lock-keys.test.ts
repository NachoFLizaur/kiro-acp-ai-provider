import { expect, test } from "bun:test"
import { loadPersistedSession } from "../src/session-storage"
import { affinity, sessionFixture, turn, user } from "./session-choice-fixture"

const settle = () => new Promise<void>(resolve => setTimeout(resolve, 10))

for (const explicit of [undefined, "explicit"]) for (const command of ["clear", "compact"])
  test(`${command} waits for the set-up of every conversation on its session, explicit=${!!explicit}`, async () => {
    const h = sessionFixture("v3"), model = h.model({ sessionId: explicit })
    const ids = explicit ? ["team/a", "team_a"] : ["team/a"]
    let compacted = 0
    h.handle((m, p) => {
      if (m.method !== "_kiro/session/compact") return
      compacted++; p.reply(m.id, { success: true }); return true
    })
    try {
      for (const id of ids) expect((await turn(model, { headers: affinity(id), prompt: [user("first")] })).error).toBeUndefined()
      const setUp = Reflect.get(model, "ensureEffort")
      for (const id of ids) {
        const session = loadPersistedSession(h.cwd, id)!.kiroSessionId
        let release!: () => void, enter!: () => void
        const gate = new Promise<void>(resolve => { release = resolve }), entered = new Promise<void>(resolve => { enter = resolve })
        Reflect.set(model, "ensureEffort", async () => { enter(); await gate })
        const running = turn(model, { headers: affinity(id), prompt: [user("first"), user("second")] })
        await entered
        let settled = false
        const changing = h.client.executeCommand(explicit ?? session, command).then(value => value, error => error).finally(() => { settled = true })
        await settle()
        expect(settled).toBe(false)
        expect(compacted).toBe(0)
        release()
        await running
        const outcome: any = await changing
        // The waiting command starts as soon as the set-up ends, so it can still meet the running prompt.
        if (!outcome.success) expect(outcome.data.reason).toBe("session-busy")
        expect((await h.client.executeCommand(explicit ?? session, command)).success).toBe(true)
        compacted = 0
        Reflect.set(model, "ensureEffort", setUp)
        const current = loadPersistedSession(h.cwd, ids[0])!.kiroSessionId
        for (const key of ids) {
          expect(loadPersistedSession(h.cwd, key)?.kiroSessionId).toBe(current)
          expect((await turn(model, { headers: affinity(key), prompt: [user("next")] })).error).toBeUndefined()
          expect(h.prompts().at(-1).params.sessionId).toBe(current)
        }
        if (command === "clear") expect(current).not.toBe(session)
      }
    } finally { await h.dispose() }
  })

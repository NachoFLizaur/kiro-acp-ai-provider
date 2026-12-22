import { expect, test } from "bun:test"
import { existsSync, readdirSync } from "node:fs"
import { basename, dirname } from "node:path"
import { affinity, sessionFixture, turn, user } from "./session-choice-fixture"

for (const stage of ["session/load", "session/new", "bridge"] as const)
  test(`v2 removes only the tools file of an attempt that failed at ${stage}`, async () => {
    const h = sessionFixture("v2"), model = h.model()
    const tracked = () => [...Reflect.get(h.client, "sessionToolsFiles")] as string[]
    try {
      expect((await turn(model, { headers: affinity("healthy"), prompt: [user("Q")] })).error).toBeUndefined()
      const kept = tracked()
      expect(kept).toHaveLength(1)
      if (stage === "bridge") h.client.waitForSessionTools = async () => { throw new Error("database busy") }
      else h.handle((m, p) => {
        if (m.method !== stage) return
        p.error(m.id, -32603, "database busy"); return true
      })
      const failing = h.model({ sessionId: stage === "session/load" ? "explicit" : undefined })
      for (let i = 0; i < 2; i++)
        expect((await turn(failing, { headers: affinity("failing"), prompt: [user("Q")] })).error?.message).toContain("database busy")
      expect(tracked()).toEqual(kept)
      expect(existsSync(kept[0]!)).toBe(true)
      expect(readdirSync(dirname(kept[0]!)).filter(name => name.startsWith(basename(kept[0]!).slice(0, 15)))).toEqual([basename(kept[0]!)])
    } finally { await h.dispose() }
  })

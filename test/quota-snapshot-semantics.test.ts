import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { getQuota } from "../src/kiro-quota"

test("quota documents a retained-session snapshot rather than an account balance", () => {
  const source = readFileSync(new URL("../src/kiro-quota.ts", import.meta.url), "utf8")
  expect(source).toContain("not an account balance or lifetime total")
})

test("sessionCredits preserves its public aggregate of the latest retained reports", async () => {
  let reports = [{ sessionId: "a", meteringUsage: [{ unit: "credit", unitPlural: "credits", value: 1.25 }] },
    { sessionId: "b", meteringUsage: [{ unit: "credit", unitPlural: "credits", value: 2 }] }]
  const client = { getAllMetadata: () => reports } as any
  expect((await getQuota({ client })).sessionCredits).toBe(3.25)
  reports = [reports[1]!]
  expect((await getQuota({ client })).sessionCredits).toBe(2)
  reports = []
  expect((await getQuota({ client })).sessionCredits).toBe(0)
})

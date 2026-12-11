import { expect, test } from "bun:test"
import { ACPClient } from "../src/acp-client"

async function parse(result: unknown) {
  const client = new ACPClient({ cwd: process.cwd() })
  ;(client as any).sendRequest = async () => result
  return client.requestEffortOptions("session")
}

test.each(["low  [active]", " low [active]  ", "[active]"])("active effort label fallback accepts a trailing token (%s)", async (label) => {
  expect((await parse({ options: [{ value: "low", label }] }))?.baselineEffort).toBe("low")
})

test.each(["low[active]", "low [active] extra", "low [Active]", "low [active-ish]"])("active effort label rejects a non-token marker (%s)", async (label) => {
  expect((await parse({ options: [{ value: "low", label }] }))?.baselineEffort).toBeUndefined()
})

test("explicit active flags override labels and conflicting duplicate states stay ambiguous", async () => {
  expect((await parse({ options: [{ value: "low", label: "low [active]", active: false }, { value: "high", active: true }] }))?.baselineEffort).toBe("high")
  expect((await parse({ options: [{ value: "low", label: "low [active]" }, { value: "low", active: false }] }))?.baselineEffort).toBeUndefined()
  expect(await parse({ options: [{ value: "low", label: "low [active]", active: "yes" }] })).toBeUndefined()
})

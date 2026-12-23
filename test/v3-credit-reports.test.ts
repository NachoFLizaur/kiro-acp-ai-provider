import { expect, test } from "bun:test"
import { v3Engine } from "../src/kiro-engine"

const metering = (kind: "session_usage" | "turn_completion", credits: unknown) => {
  const event = v3Engine.usageEvent!({ sessionUpdate: "session_info_update", _meta: { kiro: { kind, [kind === "session_usage" ? "credits" : "promptTurnSummaries"]: credits } } } as any)
  return event?.kind === "usage" ? event.metering : event?.kind === "turn" ? event.metadata.meteringUsage : undefined
}

for (const kind of ["session_usage", "turn_completion"] as const) test(`one invalid credit entry leaves the ${kind} total unknown`, () => {
  const credit = (usage: unknown) => ({ unit: "credit", usage })
  expect(metering(kind, [credit(1), credit(0.5), { unit: "token", usage: -1 }])).toEqual([{ unit: "credit", unitPlural: "credits", value: 1.5 }])
  for (const invalid of [-1, Number.NaN, Infinity, "1", undefined]) expect(metering(kind, [credit(1), credit(invalid)])).toBeUndefined()
  expect(metering(kind, [])).toBeUndefined()
})

import { test } from "bun:test"
import { readFileSync } from "node:fs"
import { anonymousContinuation } from "./anonymous-continuation-fixture"
import { failureFixture } from "./v3-failure-fixtures"

const run = (kind: string) => anonymousContinuation(kind, () => failureFixture({ engine: "v3" }), path => ({ laneGeneration: JSON.parse(readFileSync(path, "utf8")).laneGeneration }))
for (const kind of ["foreign", "missing-call", "genuine"]) test(`v3 anonymous continuation binds its normalized prefix: ${kind}`, () => run(kind))
test("v3 anonymous callers with identical prefixes are treated as the same conversation", () => run("identical"))

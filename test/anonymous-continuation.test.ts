import { test } from "bun:test"
import { anonymousContinuation } from "./anonymous-continuation-fixture"

for (const kind of ["foreign", "missing-call", "genuine"]) test(`anonymous continuation binds its normalized prefix: ${kind}`, () => anonymousContinuation(kind))
test("anonymous callers with identical prefixes are treated as the same conversation", () => anonymousContinuation("identical"))

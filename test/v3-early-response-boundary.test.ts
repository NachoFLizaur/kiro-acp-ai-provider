import { test } from "bun:test"
import { responseBoundaryCase } from "./v3-response-boundary-fixture"

for (const kind of ["single", "parallel", "loader"] as const) test(`only the current host response boundary flushes calls: ${kind}`, () => responseBoundaryCase(kind))

import { test } from "bun:test"
import { responseBoundaryCase } from "./v3-response-boundary-fixture"

test("v3 batches calls beyond the legacy debounce until their response boundary", () => responseBoundaryCase("unannounced"))

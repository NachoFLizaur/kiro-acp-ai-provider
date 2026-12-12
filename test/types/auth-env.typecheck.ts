import { verifyAuth, verifyAuthAsync } from "../../src/index"

verifyAuth({ env: { HOME: "isolated" } })
void verifyAuthAsync({ env: { HOME: "isolated" }, fresh: true })
// @ts-expect-error fresh is an async-only option.
verifyAuth({ fresh: true })

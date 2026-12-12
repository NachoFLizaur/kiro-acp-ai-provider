import { afterEach, expect, test } from "bun:test"
import { KiroModeError } from "../src/kiro-engine"
import { failureFixture } from "./v3-failure-fixtures"
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn() })
test.each(["builtin", "foreign", "helpers"])("v3 validates the complete tool tag set (%s)", async (kind) => {
  const h = failureFixture({ engine: "v3" }); cleanup.push(() => h.dispose()); await h.client.start()
  const session = await h.client.createSessionWithToolsPath(h.client.createSessionToolsFilePath("tags"))
  const own = (h.client as any).sessionMcpEntries.get(session.sessionId)[0].name
  const tags = kind === "builtin" ? [{ source: "builtin", tag: "read" }]
    : kind === "foreign" ? [{ source: "mcp", tag: "@foreign/echo" }]
    : [{ source: "builtin", tag: "load_resource" }, { source: "builtin", tag: "tool_call" }, { source: "mcp", tag: `@${own}/echo` }]
  h.processes[0].notify("_kiro/tools/didChange", { sessionId: session.sessionId, tags })
  const result = h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })
  if (kind === "helpers") await expect(result).resolves.toEqual({ stopReason: "end_turn" })
  else await expect(result).rejects.toBeInstanceOf(KiroModeError)
})

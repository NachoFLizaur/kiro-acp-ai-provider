import { expect, test } from "bun:test"
import { KiroModeError } from "../src/kiro-engine"
import { failureFixture } from "./v3-failure-fixtures"

for (const tag of ["load_resource", "tool_call"]) for (const source of ["builtin", "foreign", "future", "system", "mcp", undefined, null]) test(`loader tag ${tag} accepts only native source, received ${String(source)}`, async () => {
  const h = failureFixture({ engine: "v3" })
  try {
    await h.client.start()
    const session = await h.client.createSessionWithToolsPath(h.client.createSessionToolsFilePath("sources"))
    h.processes[0].notify("_kiro/tools/didChange", { sessionId: session.sessionId, tags: [{ tag, ...(source === undefined ? {} : { source }) }] })
    const prompt = h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })
    if (source === "builtin") await expect(prompt).resolves.toEqual({ stopReason: "end_turn" })
    else await expect(prompt).rejects.toBeInstanceOf(KiroModeError)
  } finally { await h.dispose() }
})

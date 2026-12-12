import { expect, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { KiroACPConnectionError } from "../src/acp-client"
import { failureFixture } from "./v3-failure-fixtures"

for (const error of [
  { code: -32000, message: "Record expired", data: { errorType: "SessionNotFoundError" } },
  { code: -32001, message: "SESSION WAS NOT FOUND" },
  { code: -32603, message: "Could not deserialize saved session" },
]) test(`unusable saved sessions recover from ${error.message}`, async () => {
  const h = failureFixture({ engine: "v3" })
  h.handle((m, p) => {
    if (m.method !== "session/load") return
    p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error }) + "\n")
    return true
  })
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, sessionId: "saved", stall: { afterMs: 0 } })
    const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "remember this" }] },
      { role: "assistant" as const, content: [{ type: "text" as const, text: "remembered" }] },
      { role: "user" as const, content: [{ type: "text" as const, text: "recall" }] }]
    for await (const part of (await model.doStream({ headers: { "x-session-affinity": "load" }, prompt })).stream) expect(part.type).not.toBe("error")
    const sent = h.processes[0].messages.find((m: any) => m.method === "session/prompt")
    expect(sent.params.sessionId).not.toBe("saved")
    expect(sent.params.prompt[0].text).toContain("User: remember this")
  } finally { await h.dispose() }
})

test("connection errors never authorize saved-session replacement", async () => {
  const h = failureFixture({ engine: "v3" })
  try { expect(h.client.canRecoverSessionLoad(new KiroACPConnectionError("connection lost"), "saved")).toBe(false) }
  finally { await h.dispose() }
})

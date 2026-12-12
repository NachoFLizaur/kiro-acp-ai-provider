import { expect, spyOn, test } from "bun:test"
import { existsSync } from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { failureFixture } from "./v3-failure-fixtures"

test("a held configured session is retired and superseded on later turns", async () => {
  const h = failureFixture({ engine: "v3" })
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  let heldPath: string | undefined
  h.handle((m, p) => {
    if (m.method !== "session/prompt" || m.params.sessionId !== "saved") return
    heldPath = Reflect.get(h.client, "sessionBridgePaths").get("saved")
    p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "Held by another process", data: { errorType: "SessionHeldElsewhereError" } } }) + "\n")
    return true
  })
  try {
    const headers = { "x-session-affinity": "held" }
    const tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]
    const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "hello" }] }]
    for (let turn = 0; turn < 2; turn++) {
      const model = new KiroACPLanguageModel("model", { client: h.client, sessionId: "saved", stall: { afterMs: 0 } })
      for await (const part of (await model.doStream({ headers, tools, prompt })).stream) expect(part.type).not.toBe("error")
      prompt.push({ role: "user", content: [{ type: "text", text: "next" }] })
    }
    const messages = h.processes[0].messages
    expect(messages.filter((m: any) => m.method === "session/prompt" && m.params.sessionId === "saved")).toHaveLength(1)
    expect(messages.filter((m: any) => m.method === "session/new")).toHaveLength(1)
    expect(h.client.getResidentSession("saved")).toBeUndefined()
    expect(h.client.getSessionToolsFilePath("saved")).toBeUndefined()
    expect(heldPath).toBeDefined()
    expect(existsSync(heldPath!)).toBe(false)
  } finally { ready.mockRestore(); await h.dispose() }
})

import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Harness } from "./v3-fixtures"

test("v3 crash restart tracks the replacement tools file and cleans both generations", async () => {
  const h = v3Harness(), paths: string[] = []
  try {
    h.handle((m) => {
      if (m.method !== "session/prompt") return
      const bridge = Reflect.get(h.client, "sessionMcpEntries").get(m.params.sessionId)[0]
      paths.push(bridge.args[bridge.args.indexOf("--tools") + 1])
    })
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    const send = async () => {
      const result = await model.doStream({ headers: { "x-session-affinity": "crash" }, tools: [{ type: "function", name: "echo", inputSchema: { type: "object", properties: {} } }],
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      })
      for await (const part of result.stream) expect(part.type).not.toBe("error")
    }
    await send()
    h.processes[0]!.exit(1)
    await new Promise(resolve => setImmediate(resolve))
    await send()
    expect(paths).toHaveLength(2)
    expect(paths[1]).not.toBe(paths[0])
    expect(existsSync(paths[0]!)).toBe(false)
    expect(existsSync(paths[1]!)).toBe(true)
    await h.client.stop()
    expect(existsSync(paths[1]!)).toBe(false)
  } finally { await h.dispose() }
})

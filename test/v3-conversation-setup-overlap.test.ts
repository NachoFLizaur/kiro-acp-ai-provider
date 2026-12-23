import { expect, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"
import { deadline } from "./v3-call-fixture"

test("an unconfirmed bridge in one conversation does not serialize another conversation's session setup", async () => {
  const h = v3Harness()
  await h.client.start()
  let pending: any, announce!: () => void, released = false
  const entered = new Promise<void>(resolve => { announce = resolve })
  h.handle((m, p) => {
    if (m.method !== "session/new" || pending) return
    pending = { m, p }; announce(); return true
  })
  const release = () => {
    if (!pending || released) return
    released = true
    const mode = pending.m.params._meta.kiro.modeId
    pending.p.notify("_kiro/tools/didChange", { sessionId: "held-A", tags: [{ tag: `@${pending.m.params.mcpServers[0].name}/echo`, source: "mcp" }] })
    pending.p.reply(pending.m.id, { sessionId: "held-A", modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }, ...v3ConfigOptions()] })
  }
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  const options = {
    tools: [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }],
    prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "hello" }] }]
  }
  const first = model.doStream({ ...options, headers: { "x-session-affinity": "A" } })
  try {
    await deadline(entered)
    const second = await deadline(model.doStream({ ...options, headers: { "x-session-affinity": "B" } }))
    for await (const part of second.stream) expect(part.type).not.toBe("error")
    expect(released).toBe(false)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toHaveLength(1)
    release()
    for await (const part of (await first).stream) expect(part.type).not.toBe("error")
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toHaveLength(2)
  } finally { release(); await first.catch(() => {}); await h.dispose() }
})

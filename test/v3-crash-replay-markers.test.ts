import { expect, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { failureFixture } from "./v3-failure-fixtures"

async function interrupt(h: ReturnType<typeof failureFixture>, ids: string[]) {
  await h.client.start()
  for (const id of ids) await h.client.loadSession(id)
  h.handle(m => m.method === "session/prompt")
  const pending = ids.map(sessionId => h.client.prompt({ sessionId, prompt: [], onUpdate() {} }).catch(error => error))
  h.processes[0].stdout.end()
  await new Promise<void>(resolve => setImmediate(resolve))
  h.processes[0].emit("exit", null, "SIGKILL")
  expect((await Promise.all(pending)).every(error => error instanceof Error)).toBe(true)
}

async function recover(h: ReturnType<typeof failureFixture>, id: string) {
  const model = new KiroACPLanguageModel("model", { client: h.client, sessionId: id, stall: { afterMs: 0 } })
  const prompt: any[] = [
    { role: "user", content: [{ type: "text", text: "Earlier completed query" }] },
    { role: "assistant", content: [{ type: "text", text: "Earlier completed answer" }] },
    { role: "user", content: [{ type: "text", text: `query ${id}` }] },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: `lost-${id}`, toolName: "action", input: { id } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: `lost-${id}`, toolName: "action", output: { type: "text", value: `completed ${id}` } }] },
  ]
  for await (const part of (await model.doStream({ headers: { "x-session-affinity": id }, prompt })).stream) expect(part.type).not.toBe("error")
  return h.processes.at(-1).messages.filter((m: any) => m.method === "session/prompt").at(-1).params.prompt[0].text as string
}

for (const loaded of [true, false]) test(`v3 automatic restart retains the completed tool result with load success ${loaded}`, async () => {
  const h = failureFixture({ engine: "v3" })
  try {
    await interrupt(h, ["saved"])
    h.handle((m, p) => {
      if (!loaded && m.method === "session/load") {
        p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "Session not found" } }) + "\n")
        return true
      }
    })
    const sent = await recover(h, "saved")
    expect(sent).toContain("completed saved")
    expect(sent.includes("Earlier completed query")).toBe(!loaded)
  } finally { await h.dispose() }
})

for (const failedStart of [false, true]) test(`v3 shared-client replay markers survive transport cleanup and failed startup: ${failedStart}`, async () => {
  const h = failureFixture({ engine: "v3" })
  try {
    await interrupt(h, ["saved-A", "saved-B"])
    if (failedStart) {
      h.handle((m, p) => { if (m.method !== "initialize") return; p.reply(m.id, {}); return true })
      await expect(h.client.start()).rejects.toBeInstanceOf(Error)
    }
    h.handle(() => false)
    for (const id of ["saved-A", "saved-B"]) expect(await recover(h, id)).toContain(`completed ${id}`)
  } finally { await h.dispose() }
})

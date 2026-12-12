import { afterEach, expect, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { failureFixture } from "./v3-failure-fixtures"
let cleanup: (() => Promise<void>) | undefined
afterEach(async () => { await cleanup?.(); cleanup = undefined })
test("v3 loads only after the resident client generation ends", async () => {
  const h = failureFixture({ engine: "v3" }); cleanup = () => h.dispose()
  h.handle((m, p) => { if (m.method !== "session/load") return; p.reply(m.id, { modes: { currentModeId: h.client.getAgentName(), availableModes: [] }, configOptions: [{ id: "model", currentValue: "model", options: [] }] }); return true })
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  const send = async () => { for await (const _part of (await model.doStream({ headers: { "x-session-affinity": "resident" }, prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })).stream) {} }
  await send(); await send()
  expect(h.processes[0].messages.filter((m: any) => m.method === "session/load")).toHaveLength(0)
  await h.client.stop(); await send()
  expect(h.processes[1].messages.filter((m: any) => m.method === "session/load")).toHaveLength(1)
})

import { expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { getSessionFilePath, loadPersistedSession, persistSession } from "../src/session-storage"
import { hashPromptMessages } from "../src/session-affinity"
import { failureFixture } from "./failure-fixtures"

for (const tools of [[], [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]]) test(`v2 interception ignores v3 clear markers with ${tools.length} tools`, async () => {
  const h = failureFixture()
  const key = tools.length ? "conversation" : "conversation:ephemeral"
  const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "existing history" }] }]
  const hashes = hashPromptMessages(prompt)
  const affinityPrompts = new Map([[key, hashes]])
  const model = new KiroACPLanguageModel("model", { client: h.client, affinityPrompts })
  persistSession(h.cwd, "v3-cleared", key, true)
  const read = spyOn(fs, "readFileSync")
  try {
    Reflect.get(model, "interceptOptions").call(model, { headers: { "x-session-affinity": "conversation" }, tools, prompt })
    expect(read.mock.calls.some(call => String(call[0]) === getSessionFilePath(h.cwd, key))).toBe(false)
    expect(affinityPrompts.get(key)).toEqual(hashes)
    read.mockRestore()
    expect(loadPersistedSession(h.cwd, key)?.cleared).toBe(true)
  } finally { read.mockRestore(); await h.dispose() }
})

import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { ACPClient } from "../src/acp-client"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { hashPromptMessages } from "../src/session-affinity"
import { anonymousContinuation } from "./anonymous-continuation-fixture"

for (const kind of ["pruned", "edited", "missing-call", "genuine"]) test(kind === "edited" ? "anonymous continuation refuses a unique call with edited history" : `anonymous continuation resumes a unique call: ${kind}`, () => anonymousContinuation(kind))
test("anonymous callers with identical prefixes are treated as the same conversation", () => anonymousContinuation("identical"))

test.each(["matching", "different", "identical", "pruned"])("duplicate anonymous call IDs require a unique prefix match: %s", (kind) => {
  const client = new ACPClient({ cwd: process.cwd(), agent: "code" })
  const model = new KiroACPLanguageModel("model", { client })
  const prompt = (text: string): LanguageModelV3Prompt => [{ role: "user", content: [{ type: "text", text }] }]
  const turns = Reflect.get(model, "pendingTurns") as Map<string, unknown>
  for (const [id, text] of [["A", "conversation A"], ["B", kind === "identical" ? "conversation A" : "conversation B"]]) {
    const hashes = hashPromptMessages(prompt(text!))
    turns.set(id!, { pendingToolCalls: new Map([["shared-call", {}]]), conversationPrefix: { length: hashes.length, digest: createHash("sha256").update(JSON.stringify(hashes)).digest("hex") } })
  }
  const options = { prompt: kind === "pruned" ? [] : prompt(kind === "different" ? "unknown conversation" : "conversation A") }
  const found = Reflect.get(model, "findPendingTurnForResults").call(model, [{ toolCallId: "shared-call" }], options)
  expect(found?.sessionId ?? null).toBe(kind === "matching" ? "A" : null)
})

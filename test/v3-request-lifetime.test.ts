import { expect, test } from "bun:test"
import { readdirSync, existsSync, mkdtempSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Harness } from "./v3-fixtures"

const tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]
test("anonymous completed requests release native sessions and client caches", async () => {
  const h = v3Harness(), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  try {
    for (let i = 0; i < 20; i++) {
      const result = await model.doStream({ tools, prompt: [{ role: "user", content: [{ type: "text", text: `query ${i}` }] }] })
      for await (const _ of result.stream) {}
      for (const name of ["metadata", "sessionMcpEntries", "sessionBridgePaths", "sessionTools"]) expect(Reflect.get(h.client, name).size).toBe(0)
      expect(Reflect.get(Reflect.get(h.client, "v3Sessions"), "sessions").size).toBe(0)
    }
    expect(h.processes.flatMap(p => p.messages).filter(m => m.method === "session/close").length).toBeGreaterThanOrEqual(20)
  } finally { await h.dispose() }
})

test("protected-query refusal rolls back registration and the newly allocated tools file", async () => {
  const previousTmp = process.env.TMPDIR, root = mkdtempSync(join(tmpdir(), "request-refusal-"))
  process.env.TMPDIR = root
  const h = v3Harness(), model = new KiroACPLanguageModel("model", { client: h.client, contextWindow: 64, stall: { afterMs: 0 } })
  let directory = ""
  const create = h.client.createSessionToolsFilePath.bind(h.client)
  h.client.createSessionToolsFilePath = (...args) => { const path = create(...args); directory = dirname(path); return path }
  try {
    for (let i = 0; i < 5; i++) await expect(model.doStream({ tools, prompt: [
      { role: "user", content: [{ type: "text", text: "old" }] },
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
      { role: "user", content: [{ type: "text", text: "x".repeat(10000) }] },
    ] })).rejects.toThrow("context")
    expect(h.processes.flatMap(p => p.messages).filter(m => m.method === "session/prompt")).toHaveLength(0)
    expect(Reflect.get(Reflect.get(h.client, "v3Sessions"), "sessions").size).toBe(0)
    expect(existsSync(directory) ? readdirSync(directory).filter(name => name.endsWith(".json")) : []).toEqual([])
  } finally { await h.dispose(); if (previousTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previousTmp; rmSync(root, { recursive: true, force: true }) }
})

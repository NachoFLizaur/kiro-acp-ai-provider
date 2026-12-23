import { afterEach, expect, spyOn, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { persistSession } from "../src/session-storage"
import { failureFixture } from "./failure-fixtures"

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
function fixture(kind: string, mapping?: string, affinity = true) {
  const h = failureFixture(); cleanups.push(() => h.dispose())
  if (mapping) persistSession(h.cwd, mapping, "conversation", "other-agent")
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true); cleanups.push(() => ready.mockRestore())
  const model = new KiroACPLanguageModel("model", { client: h.client, sessionId: "explicit-id", stall: { afterMs: 0 } })
  h.handle((m, p) => {
    if (m.method !== "session/load") return false
    if (kind === "not_found") { p.notify("_kiro.dev/agent/not_found", {}); return true }
    if (kind === "transport-error") {
      p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "Unexpected database failure" } }) + "\n"); return true
    }
    p.reply(m.id, { sessionId: "explicit-id", modes: { currentModeId: kind === "wrong-mode" ? "kiro_default" : "code", availableModes: [{ ...p.mode, description: kind === "inventory" ? "old-launch" : p.mode.description }] }, models: { currentModelId: "model", availableModels: [] } }); return true
  })
  const options = {
    headers: affinity ? { "x-session-affinity": "conversation" } : undefined,
    tools: [{ type: "function" as const, name: "read", inputSchema: { type: "object" as const, properties: {} } }],
    prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "Earlier request" }] }, { role: "assistant" as const, content: [{ type: "text" as const, text: "Earlier answer" }] }, { role: "user" as const, content: [{ type: "text" as const, text: "Continue" }] }],
  }
  return { ...h, model, options }
}

for (const mapping of [undefined, "different-id"]) test(`explicit session id is loaded despite ${mapping ?? "missing"} mapping`, async () => {
  const h = fixture("valid", mapping)
  for await (const _part of (await h.model.doStream(h.options)).stream) {}
  const messages = h.processes.flatMap(p => p.messages)
  expect(messages.filter(m => m.method === "session/load").map(m => m.params.sessionId)).toEqual(["explicit-id"])
  expect(messages.some(m => m.method === "session/new")).toBe(false)
  expect(h.processes).toHaveLength(1)
})

test("explicit session id loads without an affinity header", async () => {
  const h = fixture("valid", undefined, false)
  for await (const _part of (await h.model.doStream(h.options)).stream) {}
  expect(h.processes[0].messages.some((m: any) => m.method === "session/load" && m.params.sessionId === "explicit-id")).toBe(true)
})

for (const kind of ["not_found", "wrong-mode", "inventory"]) test(`explicit ${kind} isolation refusal restarts cleanly and replays history`, async () => {
  const h = fixture(kind, "different-id")
  for await (const _part of (await h.model.doStream(h.options)).stream) {}
  expect(h.processes).toHaveLength(2)
  const old = h.processes[0], next = h.processes[1]
  expect(old.messages.some((m: any) => m.method === "session/load")).toBe(true)
  expect(old.messages.some((m: any) => m.method === "session/prompt")).toBe(false)
  expect(next.messages.some((m: any) => m.method === "session/load")).toBe(false)
  expect(next.messages.some((m: any) => m.method === "session/new")).toBe(true)
  expect(JSON.stringify(next.messages.filter((m: any) => m.method === "session/prompt"))).toContain("Earlier request")
  const tools = Reflect.get(h.model, "sessionToolsFiles").values().next().value
  expect(JSON.parse(readFileSync(tools.filePath, "utf8")).ipcPort).toBe(h.client.getIpcPort())
  expect(h.client.isRunning()).toBe(true)
})

test("explicit load propagates non-isolation errors without replacement or replay", async () => {
  const h = fixture("transport-error")
  await expect(h.model.doStream(h.options)).rejects.toThrow("Unexpected database failure")
  expect(h.processes).toHaveLength(1)
  expect(h.processes[0].messages.some((m: any) => ["session/new", "session/prompt"].includes(m.method))).toBe(false)
})

test("explicit isolation recovery still propagates a refused replacement without prompting", async () => {
  const h = fixture("inventory")
  h.handle((m, p) => {
    if (!["session/load", "session/new"].includes(m.method)) return false
    p.reply(m.id, { sessionId: "untrusted", modes: { currentModeId: "kiro_default", availableModes: [p.mode] }, models: { currentModelId: "model", availableModels: [] } }); return true
  })
  await expect(h.model.doStream(h.options)).rejects.toThrow("did not select the private agent")
  expect(h.processes).toHaveLength(2)
  expect(h.processes.flatMap(p => p.messages).some(m => m.method === "session/prompt")).toBe(false)
})

for (const kind of ["not_found", "wrong-mode", "inventory"]) test(`explicit ${kind} replacement keeps rewritten SDK tools tracked until shutdown`, async () => {
  const h = fixture(kind)
  for await (const _ of (await h.model.doStream(h.options)).stream) {}
  const path = Reflect.get(h.model, "sessionToolsFiles").values().next().value.filePath as string
  expect(existsSync(path)).toBe(true)
  await h.client.stop()
  expect(existsSync(path)).toBe(false)
  expect([...Reflect.get(h.client, "sessionToolsFiles")]).toEqual([])
})

for (const restart of ["stopped", "toolless"]) test(`ordinary ${restart} restart removes every SDK tools file at shutdown`, async () => {
  const h = failureFixture(); cleanups.push(() => h.dispose())
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true); cleanups.push(() => ready.mockRestore())
  h.handle((m, p) => {
    if (m.method !== "session/load") return false
    p.reply(m.id, { sessionId: m.params.sessionId, modes: { currentModeId: "code", availableModes: [p.mode] }, models: { currentModelId: "model", availableModels: [] } }); return true
  })
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  const options = { headers: { "x-session-affinity": "ordinary" }, prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "continue" }] }], tools: [{ type: "function" as const, name: "read", inputSchema: { type: "object" as const, properties: {} } }] }
  for await (const _ of (await model.doStream(restart === "toolless" ? { ...options, tools: undefined } : options)).stream) {}
  const first = [...Reflect.get(model, "sessionToolsFiles").values()].map((x: any) => x.filePath as string)
  if (restart === "stopped") await h.client.stop()
  for await (const _ of (await model.doStream(options)).stream) {}
  const paths = [...new Set([...first, ...[...Reflect.get(model, "sessionToolsFiles").values()].map((x: any) => x.filePath as string)])]
  expect(h.processes).toHaveLength(2)
  await h.client.stop()
  for (const path of paths) expect(existsSync(path)).toBe(false)
})

test("IPC-only SDK rewrites restore tools ownership after a generation was cleared", async () => {
  const h = failureFixture(); cleanups.push(() => h.dispose()); await h.client.start()
  const path = h.client.createSessionToolsFilePath("ipc-rewrite")
  writeFileSync(path, JSON.stringify({ tools: [], cwd: h.cwd, ipcPort: -1 }))
  Reflect.get(h.client, "sessionToolsFiles").clear()
  const model = new KiroACPLanguageModel("model", { client: h.client })
  Reflect.get(model, "ensureIpcPortInToolsFile").call(model, path)
  expect(Reflect.get(h.client, "sessionToolsFiles").has(path)).toBe(true)
  await h.client.stop(); expect(existsSync(path)).toBe(false)
})

test("port injection does not adopt a caller-owned tools file for shutdown deletion", async () => {
  const h = failureFixture(); cleanups.push(() => h.dispose())
  const path = join(h.cwd, "caller-tools.json")
  writeFileSync(path, JSON.stringify({ tools: [], cwd: h.cwd }))
  await h.client.start(path)
  expect(JSON.parse(readFileSync(path, "utf8")).ipcPort).toBe(h.client.getIpcPort())
  await h.client.stop()
  expect(existsSync(path)).toBe(true)
  expect([...Reflect.get(h.client, "sessionToolsFiles")]).toEqual([])
})

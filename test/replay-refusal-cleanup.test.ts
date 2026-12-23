import { expect, spyOn, test } from "bun:test"
import { existsSync } from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { getSessionFilePath, loadPersistedSession, persistSession } from "../src/session-storage"
import { failureFixture } from "./failure-fixtures"
import { v3Harness } from "./v3-fixtures"

const user = (text: string): any => ({ role: "user", content: [{ type: "text", text }] })
const prompt: any = [user("OLD_CONTEXT"), { role: "assistant", content: [{ type: "text", text: "answer" }] }, user("q".repeat(1000))]
const tools: any = [{ type: "function", name: "echo", inputSchema: { type: "object" } }]

for (const engine of ["v2", "v3"]) for (const affinity of ["conv", "team/a"]) for (const failure of ["refused replay", "failed model switch"])
  test(`${engine}: a ${failure} leaves no session, mapping or tools file for the retry of ${affinity}`, async () => {
    const headers = { "x-session-affinity": affinity }
    const h: any = engine === "v2" ? failureFixture() : v3Harness()
    const spies = [spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)]
    if (failure === "failed model switch") spies.push(spyOn(h.client, "setModel").mockRejectedValue(new Error("switch failed")))
    if (engine === "v2") h.handle((m: any, p: any) => {
      if (m.method !== "session/load") return
      p.reply(m.id, { sessionId: m.params.sessionId, modes: { currentModeId: h.client.getAgentName(), availableModes: [p.mode] }, models: { currentModelId: "model", availableModels: [] } })
      return true
    })
    const paths = new Set<string>(), create = h.client.createSessionToolsFilePath.bind(h.client)
    h.client.createSessionToolsFilePath = (id: string) => {
      const path = create(id)
      paths.add(path)
      return path
    }
    persistSession(h.cwd, "other", "team_a", "agent", engine as "v2" | "v3")
    try {
      const model = new KiroACPLanguageModel(failure === "refused replay" ? "model" : "other",
        { client: h.client, contextWindow: 200, stall: { afterMs: 0 } })
      for (let i = 0; i < 3; i++) {
        const error = await model.doStream({ headers, prompt, tools }).catch(error => error)
        expect(error.data?.reason ?? error.message).toBe(
          failure === "refused replay" ? "replay-protected-content-too-large" : "switch failed")
        expect(loadPersistedSession(h.cwd, affinity)).toBeNull()
        expect(existsSync(getSessionFilePath(h.cwd, affinity))).toBe(false)
      }
      expect(loadPersistedSession(h.cwd, "team_a")?.kiroSessionId).toBe("other")
      expect(paths.size).toBeGreaterThan(0)
      expect([...paths].filter(path => existsSync(path))).toEqual([])
      expect(Reflect.get(model, "sessionToolsFiles").size).toBe(0)
      expect(h.processes.flatMap((p: any) => p.messages).filter((m: any) => m.method === "session/prompt")).toHaveLength(0)
    } finally {
      for (const spy of spies) spy.mockRestore()
      await h.dispose()
    }
  })

import type { ACPClientOptions } from "../src/acp-client"
import { failureFixture as sharedFailureFixture } from "./failure-fixtures"

export function failureFixture(options: Partial<ACPClientOptions> = {}) {
  const h = sharedFailureFixture({ ...options, engine: "v3" })
  let handler: Parameters<typeof h.handle>[0] = () => false
  let sessions = 0
  h.handle((m, p) => {
    if (handler(m, p)) return true
    if (m.method === "initialize") {
      p.reply(m.id, { agentInfo: { name: "kiro-cli", version: "3.10.2" }, agentCapabilities: { sessionCapabilities: { close: {} } } })
      return true
    }
    if (m.method === "session/new") {
      p.reply(m.id, { sessionId: `session-${++sessions}`, modes: { currentModeId: m.params._meta.kiro.modeId, availableModes: [] },
        models: { currentModelId: "model", availableModels: [] }, configOptions: [{ id: "model", currentValue: "model", options: [] }] })
      return true
    }
    if (m.method === "session/load") {
      p.reply(m.id, { sessionId: m.params.sessionId, modes: { currentModeId: h.client.getAgentName(), availableModes: [] },
        models: { currentModelId: "model", availableModels: [] }, configOptions: [{ id: "model", currentValue: "model", options: [] }] })
      return true
    }
    if (m.method === "session/close") { p.reply(m.id, {}); return true }
    return false
  })
  return { ...h, handle(fn: typeof handler) { handler = fn } }
}

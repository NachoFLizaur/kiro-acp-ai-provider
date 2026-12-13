import { expect, spyOn, test } from "bun:test"
import { v3Harness } from "./v3-fixtures"

for (const requested of ["model", "missing"]) test(`a bounded bare single-model catalogue permits only its advertised id: ${requested}`, async () => {
  const h = v3Harness()
  let timing: ReturnType<typeof spyOn> | undefined
  try {
    await h.client.start()
    h.handle((m, p) => {
      if (m.method !== "session/new") return
      const mode = m.params._meta.kiro.modeId
      p.notify("_kiro/tools/didChange", { sessionId: "bare", tags: [] })
      p.reply(m.id, { sessionId: "bare", modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }, { id: "model", currentValue: "model", options: [{ value: "model" }] }] })
      return true
    })
    const session = await h.client.createSession()
    const wait = Reflect.get(h.client, "waitForConfig").bind(h.client)
    timing = spyOn(h.client as any, "waitForConfig").mockImplementation((id: any, predicate: any) => wait(id, predicate, 10))
    if (requested === "model") await expect(h.client.waitForModelOption(session.sessionId, requested)).resolves.toBeUndefined()
    else await expect(h.client.waitForModelOption(session.sessionId, requested)).rejects.toThrow("Model options did not become available")
    expect(Reflect.get(h.client, "v3Sessions").listeners.size).toBe(0)
    expect(h.processes[0]!.messages.some(m => m.method === "session/prompt" || m.method === "session/set_config_option")).toBe(false)
  } finally { timing?.mockRestore(); await h.dispose() }
})

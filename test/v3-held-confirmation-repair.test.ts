import { expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

for (const operation of ["load", "set_mode"]) for (const proof of ["reply", "notification"]) test(`a held ${operation} ${proof} cannot confirm after profile repair`, async () => {
  const h = v3Harness()
  let release = () => {}, entered = () => {}
  const entering = new Promise<void>(done => { entered = done })
  let held: Promise<any> | undefined
  try {
    await h.client.start()
    h.handle((m, p) => {
      if (m.method !== `session/${operation}`) return
      release = () => {
        if (proof === "notification") p.notify("session/update", { sessionId: m.params.sessionId,
          update: { sessionUpdate: "current_mode_update", currentModeId: h.client.getAgentName() } })
        p.reply(m.id, operation === "load" ? { sessionId: m.params.sessionId, modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions() }
          : proof === "reply" ? { currentModeId: h.client.getAgentName() } : {})
      }
      entered()
      return true
    })
    const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, ...(operation === "load" ? { sessionId: "saved" } : {}), stall: { afterMs: 0 } })
    const options = { headers: { "x-session-affinity": "held-confirmation" } }
    const prompt: any[] = [{ role: "user", content: [{ type: "text", text: "Remember zebra42" }] }]
    let old = "saved"
    if (operation === "set_mode") {
      for await (const _part of (await model.doStream({ ...options, prompt })).stream) {}
      old = h.processes[0]!.messages.find(m => m.method === "session/prompt").params.sessionId
      held = h.client.setMode(old, h.client.getAgentName()!).catch(error => error)
    }
    prompt.push({ role: "assistant", content: [{ type: "text", text: "Remembered" }] }, { role: "user", content: [{ type: "text", text: "continue" }] })
    if (operation === "load") held = model.doStream({ ...options, prompt }).catch(error => error)
    await entering
    const path = join(h.cwd, ".kiro", "agents", `${h.client.getAgentName()}.json`)
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), prompt: "changed" }))
    const repaired = h.client.createSession()
    queueMicrotask(() => h.processes[0]!.notify("_kiro/policy/changed", {}))
    await repaired
    release()
    if (operation === "set_mode") expect(await held).toBeInstanceOf(Error)
    const recovery = operation === "load" ? await held : await model.doStream({ ...options, prompt })
    for await (const part of recovery.stream) expect(part.type).not.toBe("error")
    expect(h.client.getResidentSession(old)).toBeUndefined()
    const prompts = h.processes[0]!.messages.filter(m => m.method === "session/prompt")
    expect(prompts.filter(m => m.params.sessionId === old)).toHaveLength(operation === "load" ? 0 : 1)
    expect(prompts.at(-1).params.sessionId).not.toBe(old)
    expect(JSON.stringify(prompts.at(-1).params.prompt)).toContain("zebra42")
  } finally { release(); await h.dispose(); await held?.catch(() => {}) }
})

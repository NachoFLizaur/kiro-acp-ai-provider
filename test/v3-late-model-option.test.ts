import { expect, spyOn, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { affinity, sessionFixture, user } from "./session-choice-fixture"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

for (const placeholder of [false, true])
  for (const current of ["model", "other"])
    test(`late catalogue is awaited before switching or skipping: placeholder=${placeholder}, current=${current}`, async () => {
      const h = v3Harness()
      let timer: ReturnType<typeof setTimeout> | undefined
      let published = false
      try {
        await h.client.start()
        h.handle((m, p) => {
          if (m.method === "session/new") {
            const mode = m.params._meta.kiro.modeId
            p.notify("_kiro/tools/didChange", { sessionId: "late", tags: [] })
            p.reply(m.id, { sessionId: "late", modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode },
              ...(placeholder ? [{ id: "model", currentValue: "model", options: [{ value: "model" }] }] : []),
              ] })
            timer = setTimeout(() => {
              published = true; p.notify("session/update", { sessionId: "late", update: { sessionUpdate: "config_option_update", configOptions: v3ConfigOptions(current) } })
            }, 10)
            return true
          }
          if (m.method === "session/set_config_option") {
            expect(published).toBe(true)
            p.reply(m.id, { configOptions: v3ConfigOptions(m.params.value) })
            return true
          }
          if (m.method === "session/prompt") expect(published).toBe(true)
        })
        const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
        for await (const part of (await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })).stream) expect(part.type).not.toBe("error")
        expect(h.processes[0]!.messages.filter(m => m.method === "session/set_config_option")).toHaveLength(current === "model" ? 0 : 1)
        expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toHaveLength(1)
      } finally { clearTimeout(timer); await h.dispose() }
    })

for (const saved of [true, false])
  test(`a cancel ends the wait for a missing catalogue and frees its ${saved ? "saved" : "new"} conversation`, async () => {
    const h = sessionFixture("v3", { env: { KIRO_API_KEY: "made-up-key-0123456789" } })
    const waiting = Promise.withResolvers<void>(), timers = new Set<unknown>()
    const set = spyOn(globalThis, "setTimeout"), clear = spyOn(globalThis, "clearTimeout"), abort = new AbortController()
    let listed = false
    if (saved) h.save("saved", "chat")
    h.handle((m, p) => {
      if (m.method !== "session/new" && m.method !== "session/load" || !m.params._meta?.kiro?.modeId || listed) return
      const mode = m.params._meta.kiro.modeId, sessionId = m.params.sessionId ?? `unlisted-${m.id}`
      p.notify("_kiro/tools/didChange", { sessionId, tags: m.params.mcpServers.map((server: any) => ({ tag: `@${server.name}/echo`, source: "mcp" })) })
      p.reply(m.id, { sessionId, modes: { currentModeId: mode, availableModes: [] }, configOptions: [{ id: "mode", currentValue: mode, options: [] }] })
      return true
    })
    const wait = Reflect.get(h.client, "waitForConfig")
    const waits = spyOn(h.client as any, "waitForConfig").mockImplementation(function (this: unknown, ...args: any[]) {
      const known = set.mock.results.length, result = wait.apply(h.client, args)
      set.mock.calls.slice(known).forEach(([, delay], index) => { if (delay === 2000) timers.add(set.mock.results[known + index]!.value) })
      waiting.resolve()
      return result
    } as any)
    const send = async (abortSignal?: AbortSignal) => {
      const parts: any[] = []
      for await (const part of (await h.model().doStream({ headers: affinity("chat"), prompt: [user("hi")], abortSignal })).stream) parts.push(part)
      return parts
    }
    try {
      const cancelled = send(abort.signal).catch(error => error)
      await waiting.promise
      abort.abort()
      expect(await Promise.race([cancelled.then(() => "ended"), Bun.sleep(1500).then(() => "still waiting")])).toBe("ended")
      expect(waits).toHaveBeenCalledTimes(1)
      expect(timers.size).toBe(1)
      for (const timer of timers) expect(clear.mock.calls.some(([cleared]) => cleared === timer)).toBe(true)
      expect(Reflect.get(h.client, "v3Sessions").listeners.size).toBe(0)
      expect(h.prompts()).toHaveLength(0)

      listed = true
      if (saved) h.processes[0]!.notify("session/update", { sessionId: "saved", update: {
        sessionUpdate: "config_option_update", configOptions: v3ConfigOptions() } })
      expect((await send()).filter(part => part.type === "error")).toEqual([])
      expect(h.prompts()).toHaveLength(1)
      if (saved) expect(h.log()).toEqual(["load:saved", "prompt:saved"])
      expect(h.processes).toHaveLength(1)
    } finally { waits.mockRestore(); set.mockRestore(); clear.mockRestore(); await h.dispose() }
  })

import { afterEach, expect, spyOn, test } from "bun:test"
import { ACPClient, KiroACPError } from "../src/acp-client"
import { engineDefaults, engineFor, KiroV3CompatibilityError } from "../src/kiro-engine"
import { resetEngineCompatibility } from "../src/engine-selection"
import { v3Harness } from "./v3-fixtures"

afterEach(() => { engineDefaults.value = "v2"; resetEngineCompatibility() })

for (const explicit of [false, true])
  for (const failure of ["spawn", "initialize crash", "probe crash", "authentication", "initialize timeout", "observation timeout", "close timeout", "unrelated exit 2"]) {
    test(`unclassified ${failure} propagates without fallback/cache, explicit=${explicit}`, async () => {
      engineDefaults.value = "v3"
      const h = v3Harness({ engine: explicit ? "v3" : undefined }), warning = spyOn(console, "warn").mockImplementation(() => {})
      let origin: unknown, other: ACPClient | undefined
      const originalStart = Reflect.get(h.client, "startProcess").bind(h.client), originalProbe = Reflect.get(h.client, "checkV3Compatibility").bind(h.client)
      const start = spyOn(h.client as any, "startProcess").mockImplementation(async (...args: any[]) => { try { return await originalStart(...args) } catch (e) { origin = e; throw e } })
      const probe = spyOn(h.client as any, "checkV3Compatibility").mockImplementation(async () => { try { return await originalProbe() } catch (e) { origin = e; throw e } })
      const originalRequest = Reflect.get(h.client, "sendRequest").bind(h.client)
      const request = spyOn(h.client as any, "sendRequest").mockImplementation((method: string, params: unknown, timeout?: number) =>
        originalRequest(method, params, failure === "initialize timeout" && method === "initialize" || failure === "close timeout" && method === "session/close" ? 3 : timeout))
      const originalTimer = globalThis.setTimeout
      const timer = spyOn(globalThis, "setTimeout").mockImplementation(((callback: any, delay?: number, ...args: any[]) =>
        originalTimer(callback, failure === "observation timeout" && delay === 5000 ? 3 : delay, ...args)) as typeof setTimeout)
      const timeoutError = new KiroACPError("temporary startup timeout", -1)
      const timeout = spyOn(h.client as any, "createTimeoutError").mockReturnValue(timeoutError)
      h.handle((m, p) => {
        if (!p.argv.includes("v3")) return
        if (m.method === "initialize") {
          if (failure === "spawn") { p.emit("error", new Error("spawn EACCES")); return true }
          if (failure === "initialize crash" || failure === "unrelated exit 2") {
            p.stderr.write("Authentication failed while preparing --agent-engine v3; not an argument rejection\n")
            p.exit(failure === "unrelated exit 2" ? 2 : 1); return true
          }
          if (failure === "authentication") { p.error(m.id, -32603, "Authentication required"); return true }
          if (failure === "initialize timeout") return true
        }
        if (m.method === "session/new") {
          if (failure === "probe crash") { p.exit(1); return true }
          if (failure === "observation timeout") {
            const mode = m.params._meta.kiro.modeId
            p.reply(m.id, { sessionId: "probe", modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }] }); return true
          }
        }
        if (failure === "close timeout" && m.method === "session/close") return true
      })
      try {
        const error = await h.client.start().then(() => undefined, e => e)
        expect(error).toBeInstanceOf(Error)
        expect(error).not.toBeInstanceOf(KiroV3CompatibilityError)
        expect(error).toBe(origin)
        expect(engineFor(h.client).id).toBe("v3")
        expect(warning).not.toHaveBeenCalled()
        expect(h.processes).toHaveLength(1)
        h.handle(() => false)
        await h.client.start()
        expect(engineFor(h.client).id).toBe("v3")
        other = new ACPClient(h.client.getOptions())
        await other.start()
        expect(engineFor(other).id).toBe("v3")
        expect(h.processes.every(p => p.argv.includes("v3"))).toBe(true)
        expect(h.processes.flatMap(p => p.messages).some(m => m.method === "session/prompt")).toBe(false)
        expect(warning).not.toHaveBeenCalled()
      } finally { start.mockRestore(); probe.mockRestore(); request.mockRestore(); timeout.mockRestore(); timer.mockRestore(); await other?.stop(); warning.mockRestore(); await h.dispose() }
    })
  }

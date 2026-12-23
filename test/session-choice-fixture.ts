import { spyOn } from "bun:test"
import { createKiroAcp } from "../src/kiro-acp-provider"
import { KiroACPLanguageModel, type KiroACPModelConfig } from "../src/kiro-acp-model"
import type { ACPClientOptions } from "../src/acp-client"
import { inlineAgentId } from "../src/kiro-engine"
import { persistSession } from "../src/session-storage"
import { v3Harness } from "./v3-fixtures"

export const engines = ["v2", "v3"] as const
export type Engine = (typeof engines)[number]
export const echo = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]
export const user = (text: string): any => ({ role: "user", content: [{ type: "text", text }] })
export const assistant = (text: string): any => ({ role: "assistant", content: [{ type: "text", text }] })
export const affinity = (id: string, extra: Record<string, string> = {}) => ({ "x-session-affinity": id, ...extra })

export function sessionFixture(engine: Engine, options: Partial<ACPClientOptions> = {}) {
  const h = v3Harness({ engine, ...options })
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  const messages = () => h.processes.flatMap(p => p.messages)
  return {
    ...h,
    messages,
    model: (config: Partial<KiroACPModelConfig> = {}) =>
      new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 }, ...config }),
    provider: (sessionId?: string) =>
      createKiroAcp({ cwd: h.cwd, engine, agent: "code", sessionId, stall: { afterMs: 0 } }),
    save: (sessionId: string, key: string, savedEngine: Engine = engine) =>
      persistSession(
        h.cwd, sessionId, key,
        savedEngine === "v3" ? inlineAgentId({ cwd: h.cwd, agent: "code" }) : "code",
        savedEngine
      ),
    /** Session requests in order, without the v3 startup check. */
    log: () => messages()
      .filter(m => /^session\/(new|load|prompt)$/.test(m.method))
      .filter(m => m.method !== "session/new" || m.params._meta?.kiro?.modeId !== "kiro-acp-sdk-toolless")
      .map(m => m.params.sessionId ? `${m.method.slice(8)}:${m.params.sessionId}` : "new"),
    prompts: () => messages().filter(m => m.method === "session/prompt"),
    async dispose() { ready.mockRestore(); await h.dispose() },
  }
}

export async function turn(model: any, options: any): Promise<{ error?: any; body?: any }> {
  try {
    const result = await model.doStream({ tools: echo, ...options })
    let error: any
    for await (const part of result.stream) if (part.type === "error") error = part.error
    return { error, body: result.request?.body }
  } catch (error) { return { error } }
}

import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { execFileSync } from "node:child_process"
import { AsyncLocalStorage } from "node:async_hooks"
import type { KiroACPProvider, ACPClient, ACPSession } from "../../src/index"
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart, LanguageModelV3 } from "@ai-sdk/provider"
import type { Case } from "./cases"

export interface Options {
  engine: "v2" | "v3"; model: string; effort: string; maxPrompts: number; timeout: number; only: string[]; dryRun: boolean; report: string
}
export interface Row { name: string; result: "PASS" | "FAIL" | "SKIP"; detail: string; prompts: number }
export interface Report { engine: string; model: string; effort: string; maxPrompts: number; prompts: number; cases: Row[]; version?: string }
type Wire = { client: ACPClient; method: string; params: any }
export type ToolCall = Extract<LanguageModelV3StreamPart, { type: "tool-call" }>
export interface Step { text: string; calls: ToolCall[]; finish?: Extract<LanguageModelV3StreamPart, { type: "finish" }>; errors: unknown[] }
export interface Conversation {
  provider: KiroACPProvider; model: LanguageModelV3; headers: Record<string, string>; prompt: LanguageModelV3Prompt
}
export const user = (text: string): LanguageModelV3Prompt[number] => ({ role: "user", content: [{ type: "text", text }] })
class CheckFailure extends Error {}
class CheckSkip extends Error {}
export function check(condition: unknown, message: string): asserts condition { if (!condition) throw new CheckFailure(message) }
export function skip(reason: string): never { throw new CheckSkip(reason) }
export const tools = ["alpha", "beta", "large"].map(name => ({ type: "function" as const, name, description: name === "large" ? "Return a long archive with an END_MARKER near its end" : "Return a private check token", inputSchema: { type: "object" as const, properties: {} } }))

async function bounded<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new CheckFailure(message)), ms) })]) }
  finally { clearTimeout(timer) }
}

export class Harness {
  readonly root = process.env.KIRO_LIVE_ROOT!
  readonly cwd = join(this.root, "project")
  readonly wire: Wire[] = []
  readonly updates: Array<{ client: ACPClient; sessionId: string; update: any }> = []
  readonly clients = new Set<ACPClient>()
  readonly providers = new Set<KiroACPProvider>()
  readonly violations: string[] = []
  readonly tokens = { alpha: `ALPHA-${randomUUID()}`, beta: `BETA-${randomUUID()}`, large: `END-${randomUUID()}` }
  readonly report: Report
  signal = new AbortController()
  active = false
  readonly context = new AsyncLocalStorage<{ active: boolean; abort: AbortController }>()
  casePrompts = 0
  caseLimit = 2
  finished?: Step
  private control?: Promise<{ provider: KiroACPProvider; session: ACPSession; init: any }>
  private baseline?: Promise<{ conversation: Conversation; result: Step }>
  private permissions = new WeakMap<ACPClient, Map<number, any>>()
  private undo: Array<() => void> = []
  private ownedProcesses = new Map<number, string>()

  constructor(readonly options: Options, readonly sdk: typeof import("../../src/index")) {
    this.report = { engine: options.engine, model: options.model, effort: options.effort, maxPrompts: options.maxPrompts, prompts: 0, cases: [] }
    this.installObservation()
  }

  save(): void { writeFileSync(process.env.KIRO_LIVE_REPORT!, JSON.stringify(this.report), { mode: 0o600 }) }

  private installObservation(): void {
    const h = this
    const prototype = this.sdk.ACPClient.prototype as any
    const replace = (name: string, wrapper: (original: Function) => Function) => {
      const original = prototype[name]; check(typeof original === "function", `SDK observation seam missing: ${name}`)
      prototype[name] = wrapper(original); this.undo.push(() => { prototype[name] = original })
    }
    replace("sendRequest", original => function(this: ACPClient, method: string, params: any, ...rest: any[]) {
      h.clients.add(this)
      if (method === "session/prompt") {
        // Count at the final send boundary, including replay/recovery prompts.
        // Exhaustion rejects before writing bytes; no option disables the cap.
        const context = h.context.getStore()
        if (!h.active || !context?.active || context.abort.signal.aborted || h.report.prompts >= h.options.maxPrompts || h.casePrompts >= h.caseLimit) return Promise.reject(new CheckFailure("Prompt budget exhausted or case ended"))
        h.report.prompts++; h.casePrompts++; h.save()
        const session = (this as any).sessions.get(params.sessionId)
        if (h.options.engine === "v3" && session?.modes?.currentModeId !== this.getAgentName()) h.violations.push("A prompt lacked a verified own agent mode")
      }
      h.wire.push({ client: this, method, params })
      if (h.wire.length > 10000) return Promise.reject(new Error("Wire observation limit reached"))
      return original.call(this, method, params, ...rest)
    })
    replace("handleLine", original => function(this: ACPClient, line: string) {
      try {
        const message = JSON.parse(line)
        if (message.method === "session/request_permission") {
          let pending = h.permissions.get(this)
          if (!pending) { pending = new Map(); h.permissions.set(this, pending) }
          pending.set(message.id, message.params)
        }
        const update = message.params?.update
        if (message.method === "session/update" && update) {
          h.updates.push({ client: this, sessionId: message.params.sessionId, update })
          if (h.updates.length > 10000) h.updates.shift()
        }
        if (message.method === "session/update" && update?.sessionUpdate === "tool_call") h.observeTool(this, message.params.sessionId, update)
      } catch { /* Non-JSON input is left to the SDK. */ }
      return original.call(this, line)
    })
    replace("sendResponse", original => function(this: ACPClient, id: number, result: any) {
      const request = h.permissions.get(this)?.get(id)
      if (request) {
        h.permissions.get(this)!.delete(id)
        const option = request.options?.find((item: any) => (item.optionId ?? item.id) === result?.outcome?.optionId)
        const server = request._meta?.kiro?.mcpTool?.identity?.serverName ?? request._meta?.mcpToolIdentity?.serverName
        const own = (this as any).sessionMcpEntries.get(request.sessionId)?.some((entry: any) => entry.name === server)
        if (own && (result?.outcome?.outcome !== "selected" || option?.kind !== "allow_once")) h.violations.push("Own bridge permission was not an offered allow_once")
        if (own && option?.kind === "allow_once") h.allowedPermissions++
      }
      return original.call(this, id, result)
    })
    replace("stop", original => function(this: ACPClient, ...args: any[]) {
      h.descendants()
      return original.apply(this, args)
    })
  }

  allowedPermissions = 0
  private observeTool(client: ACPClient, sessionId: string, update: any): void {
    // Historical records replayed by load are not new tool invocations.
    if (update._meta?.kiro?.replay === true || (client as any).loadingSessions.has(sessionId)) return
    const own: string[] = ((client as any).sessionMcpEntries.get(sessionId) ?? []).map((entry: any) => entry.name)
    const title = String(update.title ?? "")
    const loader = title === "Tool Load" && own.some(name => String(update.rawInput?.id ?? "").startsWith(`tool::${name}::`))
    const bridge = own.some(name => title === `@${name}/${title.split("/").at(-1)}` || title.startsWith(`Running: @${name}/`))
    if (!loader && !bridge) this.violations.push("A non-bridge tool call appeared on the wire")
  }

  provider(): KiroACPProvider {
    const provider = this.sdk.createKiroAcp({ cwd: this.cwd, engine: this.options.engine, agent: "live-check", effort: this.options.effort,
      agentPrompt: "Follow the user's check instructions exactly. Only use the tools offered for this session. Never retry a failed tool. Keep answers short.",
      stall: { afterMs: 0 }, onPermission: () => ({ outcome: { outcome: "cancelled" } }) })
    this.providers.add(provider); this.clients.add(provider.getClient())
    return provider
  }

  async getControl() {
    this.control ??= (async () => {
      const provider = this.provider()
      const init = await provider.getClient().start()
      const session = await provider.getClient().createSession()
      return { provider, session, init }
    })()
    return this.control
  }

  conversation(text: string, provider = this.provider(), affinity = `live-${randomUUID()}`): Conversation {
    return { provider, model: provider(this.options.model), prompt: [user(text)], headers: { "x-session-affinity": affinity, "x-opencode-session-id": affinity } }
  }

  async step(conversation: Conversation, onPart?: (part: LanguageModelV3StreamPart) => void, offeredTools = tools): Promise<Step> {
    const result = await conversation.model.doStream({ headers: conversation.headers, prompt: conversation.prompt, tools: offeredTools, abortSignal: (this.context.getStore()?.abort ?? this.signal).signal })
    const step: Step = { text: "", calls: [], errors: [] }
    for await (const part of result.stream) {
      onPart?.(part)
      if (part.type === "text-delta") step.text += part.delta
      if (part.type === "tool-call") step.calls.push(part)
      if (part.type === "finish") step.finish = part
      if (part.type === "error") step.errors.push(part.error)
    }
    return step
  }

  results(conversation: Conversation, step: Step, interrupted = false): void {
    conversation.prompt.push({ role: "assistant", content: step.calls.map(call => ({ type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) })) })
    conversation.prompt.push({ role: "tool", content: step.calls.map(call => {
      check(call.toolName in this.tokens, "Unexpected host tool")
      const value = call.toolName === "large" ? `${"archive record\n".repeat(5800)}\nEND_MARKER=${this.tokens.large}` : this.tokens[call.toolName as keyof typeof this.tokens]
      return { type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, output: { type: interrupted ? "error-text" as const : "text" as const, value: interrupted ? "Interrupted by the host" : value } }
    }) })
  }

  async turn(conversation: Conversation, first?: Step): Promise<Step> {
    let step = first ?? await this.step(conversation)
    for (let i = 0; step.calls.length; i++) {
      check(i < 4, "Too many host tool steps")
      check(step.errors.length === 0, "Tool step returned a stream error")
      this.results(conversation, step)
      step = await this.step(conversation)
    }
    check(step.errors.length === 0 && step.finish?.finishReason.unified === "stop", "Turn did not finish successfully")
    conversation.prompt.push({ role: "assistant", content: [{ type: "text", text: step.text }] })
    this.finished = step
    return step
  }

  async getBaseline() {
    this.baseline ??= (async () => {
      const conversation = this.conversation("In ONE model response call alpha and beta in parallel, once each, both in the same message. Load their schemas with load_resource first if deferred. Then reply with both exact tool results and nothing else.")
      const first = await this.step(conversation)
      check(first.calls.length === 2 && new Set(first.calls.map(call => call.toolName)).size === 2, "alpha and beta were not delivered in one host step")
      const result = await this.turn(conversation, first)
      check(result.text.includes(this.tokens.alpha) && result.text.includes(this.tokens.beta), "Final answer lost a host tool result")
      return { conversation, result }
    })()
    return this.baseline
  }

  promptedSession(conversation: Conversation): string {
    const sid = this.wire.filter(frame => frame.method === "session/prompt" && frame.client === conversation.provider.getClient()).at(-1)?.params.sessionId
    check(typeof sid === "string", "No prompted session observed")
    return sid
  }

  saveUnknown(affinity: string, prefix: LanguageModelV3Prompt): string {
    const directory = join(process.env.XDG_DATA_HOME!, "kiro-acp-ai-provider", "sessions", createHash("md5").update(this.cwd).digest("hex").slice(0, 8))
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const id = randomUUID()
    writeFileSync(join(directory, `${affinity}.json`), JSON.stringify({ kiroSessionId: id, lastUsed: Date.now() }), { mode: 0o600 })
    writeFileSync(join(directory, `${affinity}.prompt.json`), JSON.stringify({ hashes: this.sdk.hashPromptMessages(prefix), lastUsed: Date.now() }), { mode: 0o600 })
    return id
  }

  async waitUntil(predicate: () => boolean): Promise<void> {
    for (let i = 0; i < 80; i++) {
      if (predicate()) return
      if ((this.context.getStore()?.abort ?? this.signal).signal.aborted) throw new Error("Case ended")
      await Bun.sleep(25)
    }
    throw new Error("Condition did not settle within two seconds")
  }

  private processRows() {
    return execFileSync("ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8", timeout: 2000 }).split("\n").flatMap(line => {
      const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
      return match ? [{ pid: Number(match[1]), parent: Number(match[2]), command: match[3] }] : []
    })
  }

  descendants(root = process.pid): Array<{ pid: number; command: string }> {
    const rows = this.processRows()
    const found: typeof rows = []; const pending = [root]
    while (pending.length) {
      const parent = pending.shift()
      for (const row of rows.filter(row => row.parent === parent)) { found.push(row); pending.push(row.pid) }
    }
    const owned = found.filter(row => !/^(?:\S*\/)?ps\s/.test(row.command))
    for (const row of owned) this.ownedProcesses.set(row.pid, row.command)
    return owned
  }

  private aliveOwned(): Array<{ pid: number; command: string }> {
    this.descendants()
    return this.processRows().filter(row => this.ownedProcesses.get(row.pid) === row.command)
  }

  killClient(client: ACPClient): void {
    const process = (client as any).process
    check(process?.pid, "No running Kiro process to kill")
    for (const row of this.descendants(process.pid).reverse()) { try { globalThis.process.kill(row.pid, "SIGKILL") } catch {} }
    process.kill("SIGKILL")
  }

  async shutdown(): Promise<void> {
    await bounded(Promise.allSettled([...this.providers].map(provider => provider.shutdown())).then(() => Promise.allSettled([...this.clients].map(client => client.stop()))), 6000, "SDK shutdown timed out")
  }

  residue(): { processes: number; agents: number; tools: number } {
    const entries = (path: string) => existsSync(path) ? readdirSync(path) : []
    return { processes: this.aliveOwned().length, agents: entries(join(this.cwd, ".kiro", "agents")).length,
      tools: entries(join(process.env.TMPDIR!, "kiro-acp")).filter(name => name.endsWith(".json")).length }
  }

  async close(): Promise<void> {
    this.active = false; this.signal.abort()
    try {
      await this.shutdown()
      for (let i = 0; i < 80 && this.residue().processes > 0; i++) await Bun.sleep(25)
      const residue = this.residue()
      check(residue.processes === 0 && residue.agents === 0 && residue.tools === 0, "Shutdown left owned processes or generated files")
    } finally {
      for (const row of this.aliveOwned().reverse()) { try { process.kill(row.pid, "SIGKILL") } catch {} }
      for (const undo of this.undo.reverse()) undo()
    }
  }
}

export async function runChecks(options: Options, selected: Case[]): Promise<void> {
  const sdk: typeof import("../../src/index") = await import(new URL("../../dist/index.js", import.meta.url).href)
  const harness = new Harness(options, sdk)
  try {
    const auth = await sdk.verifyAuthAsync({ fresh: true })
    harness.report.version = auth.version
    check(auth.installed && auth.authenticated && !auth.inconclusive, "Kiro login required; isolated whoami did not confirm an account")
    for (const item of selected) {
      harness.active = true; harness.casePrompts = 0; harness.caseLimit = item.prompts; harness.signal = new AbortController()
      const context = { active: true, abort: harness.signal }
      const used = harness.report.prompts
      const violations = harness.violations.length
      try {
        const detail = await bounded(harness.context.run(context, () => item.run(harness)), options.timeout, "Per-case timeout")
        check(harness.violations.length === violations, harness.violations.slice(violations).join("; "))
        harness.report.cases.push({ name: item.name, result: "PASS", detail, prompts: harness.report.prompts - used })
      } catch (error) {
        // Errors can contain local paths or server payloads. Persist only known
        // assertion messages, never the wire, stderr, or account information.
        const policy = harness.violations.slice(violations)
        const safe = policy.length ? policy.join("; ") : error instanceof CheckFailure || error instanceof CheckSkip
          ? error.message : "SDK or protocol failure (use a smaller --only selection to isolate)"
        harness.report.cases.push({ name: item.name, result: error instanceof CheckSkip && !policy.length ? "SKIP" : "FAIL", detail: safe, prompts: harness.report.prompts - used })
        harness.active = false; harness.signal.abort()
        await harness.shutdown().catch(() => {})
      } finally { context.active = false; harness.active = false; harness.save() }
    }
  } catch {
    harness.report.cases.push({ name: "preflight", result: "FAIL", detail: "Build or login unavailable; isolated kiro-cli whoami must confirm a logged-in account", prompts: 0 })
  } finally {
    await harness.close().catch(() => { harness.report.cases.push({ name: "cleanup", result: "FAIL", detail: "Cleanup did not settle", prompts: 0 }) })
    harness.save()
    if (harness.report.cases.some(row => row.result === "FAIL")) process.exitCode = 1
  }
}

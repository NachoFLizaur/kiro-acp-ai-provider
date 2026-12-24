import { AsyncLocalStorage } from "node:async_hooks"
import { createHash, randomUUID } from "node:crypto"
import { execFileSync } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { deflateSync } from "node:zlib"
import { fileURLToPath } from "node:url"
import type { ACPClient, KiroACPProvider, ACPSession, KiroACPProviderSettings } from "../../src/index"
import type { LanguageModelV3, LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { guardScript, type Fault } from "./guard"
import type { Case } from "./cases"

export interface Options { engine?: "v2" | "v3"; model: string; effort: string; maxPrompts: number; timeout: number; only: string[]; dryRun: boolean; report: string }
export interface Row { name: string; result: "PASS" | "FAIL" | "SKIP"; detail: string; prompts: number }
export interface Report { engine: string; model: string; maxPrompts: number; prompts: number; cases: Row[]; version?: string }
export interface Conversation { provider: KiroACPProvider; model: LanguageModelV3; headers: Record<string, string>; prompt: LanguageModelV3Prompt }
export type ToolCall = Extract<LanguageModelV3StreamPart, { type: "tool-call" }>
export interface Step { text: string; calls: ToolCall[]; finish?: Extract<LanguageModelV3StreamPart, { type: "finish" }>; errors: unknown[] }
export interface Launch { args: string[]; cwd: string; entries: string[]; mode: number; uid: number; parentMode: number; parentUid: number; fault?: string }
export const argv = (): Launch[] => {
  const path = process.env.KIRO_LIVE_ARGV
  return path && existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : []
}
export const user = (text: string): LanguageModelV3Prompt[number] => ({ role: "user", content: [{ type: "text", text }] })
/** A PDF of one page; its text is compressed, so it cannot be read in the file itself. */
export function pdf(text: string): Buffer {
  const content = deflateSync(`BT /F1 24 Tf 72 700 Td (${text}) Tj ET`).toString("latin1")
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} /Filter /FlateDecode >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"
  ]
  let file = "%PDF-1.4\n", table = "0000000000 65535 f \n"
  for (const [index, object] of objects.entries()) {
    table += `${String(file.length).padStart(10, "0")} 00000 n \n`
    file += `${index + 1} 0 obj\n${object}\nendobj\n`
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${file.length}\n%%EOF\n`
  return Buffer.from(`${file}xref\n0 ${objects.length + 1}\n${table}${trailer}`, "latin1")
}
export class CheckFailure extends Error {}
class CheckSkip extends Error {}
/** Summarize the next step without persisting raw errors, account data or model text. */
export function stepDetail(step: Step): string {
  const names = ["Error", "TypeError", "RangeError", "AbortError", "KiroACPError", "KiroACPConnectionError", "KiroModeError", "AI_APICallError", "APICallError"]
  const reasons = ["unknown-model", "model-options-unavailable", "model-not-confirmed", "v2-unsupported", "v3-unsupported", "session-closed", "session-busy", "stream-output-overflow"]
  const categories = [
    ["Prompt budget", "prompt-budget"],
    ["Kiro did not activate", "session-mode"],
    ["Process exited", "process-exit"],
    ["Unknown model", "unknown-model"],
    ["Replay context", "context-budget"],
    ["Stream output budget", "output-budget"],
    ["Request was cancelled", "cancelled"],
    ["Client stopped", "client-stopped"]
  ]
  const errors = step.errors.slice(0, 4).map(value => {
    const error = value as { name?: string; message?: string; code?: number; data?: { reason?: string } } | null
    const message = typeof error?.message === "string" ? error.message.slice(0, 2048) : ""
    return { name: names.includes(error?.name ?? "") ? error!.name : "Error", code: typeof error?.code === "number" && Number.isFinite(error.code) ? error.code : undefined,
      reason: reasons.includes(error?.data?.reason ?? "") ? error!.data!.reason : "unclassified", category: categories.find(([prefix]) => message.startsWith(prefix!))?.[1] ?? "unclassified",
      messagePrefixHash: createHash("sha256").update(message).digest("hex").slice(0, 16) }
  })
  const reason = step.finish?.finishReason
  const finish = reason ? { unified: ["stop", "length", "content-filter", "tool-calls", "error", "other"].includes(reason.unified) ? reason.unified : "other",
    raw: ["end_turn", "max_tokens", "tool_use", "refusal", "cancelled", "stop_sequence", "error", "session-unsafe", "stop", "length", "content_filter"].includes(reason.raw ?? "")
      ? reason.raw
      : "unclassified"
  }
    : null
  return `next.calls=${step.calls.length}; next.errorCount=${step.errors.length}; next.errors=${JSON.stringify(errors)}; next.finish=${JSON.stringify(finish)}`
}
export function check(value: unknown, message: string): asserts value { if (!value) throw new CheckFailure(message) }
export function skip(message: string): never { throw new CheckSkip(message) }
export const tools = ["alpha", "beta", "large"].map(name => ({
  type: "function" as const,
  name,
  description: name === "large" ? "Archive with END_MARKER near its end" : "Return a private token",
  inputSchema: { type: "object" as const, properties: {} }
}))
export async function bounded<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try { return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new CheckFailure("Operation timed out")), ms) })]) }
  finally { clearTimeout(timer) }
}

export interface BridgeCall { name: string; input: any; text: string; completed: boolean; start?: number; done?: number; wrapped: boolean }
type Observations = Pick<Harness, "updates" | "approvals" | "permissionAsks" | "hostCalls">
const notLoaded = (id: string) => `Tool "${id}" has not been loaded yet. Load the schema with load_resource({"id":"${id}"}), then call tool_call with the same ID. ` +
  "If you requested the load and this call in the same response, the schema was not available yet: call again now that the load result is in front of you."
/** Executed calls of one session; any call without own-bridge ownership and one one-time approval fails the check. */
export function bridgeCalls(h: Observations, client: ACPClient, sid: string): BridgeCall[] {
  check(h.updates.length < 10000, "Tool observation incomplete")
  const own = new Set<string>(((client as any).sessionMcpEntries.get(sid) ?? []).map((entry: any) => entry.name))
  const frames = h.updates.filter(f => f.client === client && f.sessionId === sid && f.update._meta?.kiro?.replay !== true)
  type ObservedTool = Omit<BridgeCall, "name"> & { id: string; title: string; failed: boolean }
  const calls = new Map<string, ObservedTool>()
  for (const [index, { update }] of frames.entries()) {
    if (!["tool_call", "tool_call_update"].includes(update.sessionUpdate)) continue
    check(typeof update.toolCallId === "string" && !!update.toolCallId, "Missing native tool identity")
    const row: ObservedTool = calls.get(update.toolCallId) ?? { id: update.toolCallId, title: "", input: {}, text: "", completed: false, failed: false, wrapped: false }
    if (typeof update.title === "string") { row.title ||= update.title; row.wrapped ||= update.title === "Tool Call" }
    if (update.rawInput && typeof update.rawInput === "object") row.input = { ...row.input, ...update.rawInput }
    if (update.sessionUpdate === "tool_call" || ["pending", "in_progress"].includes(update.status)) row.start ??= index
    if (["completed", "failed", "cancelled"].includes(update.status)) { row.done = index; row.completed = update.status === "completed"; row.failed = update.status === "failed" }
    if (Array.isArray(update.content)) row.text = update.content.map((item: any) => item?.content?.text ?? "").join("\n")
    calls.set(row.id, row)
  }
  const executed: BridgeCall[] = [], refused = new Set<string>()
  for (const row of calls.values()) {
    const loader = row.title === "Tool Load", uri = String(loader ? row.input.id : row.wrapped ? row.input.tool_id ?? "" : "").match(/^tool::(.+)::([^:]+)$/)
    const direct = row.title.match(/@([^/\s]+)\/([^/\s]+)$/), server = uri?.[1] ?? direct?.[1], name = uri?.[2] ?? direct?.[2]
    if (uri && direct) check(uri[1] === direct[1] && uri[2] === direct[2], "Conflicting tool ownership")
    check(server && name && own.has(server), "Built-in or non-own tool observed")
    if (loader) continue
    const approvals = h.approvals.filter(a => a.client === client && a.sessionId === sid && a.callId === row.id)
    const asks = h.permissionAsks.filter(a => a.client === client && a.sessionId === sid && a.callId === row.id)
    // Kiro refuses a wrapped call whose schema is not loaded without asking or reaching the bridge.
    if (row.wrapped && row.failed && !asks.length && !approvals.length && row.text === notLoaded(row.input.tool_id)) { refused.add(name); continue }
    check(approvals.length === 1 && approvals[0]!.server === server, "Tool lacks exactly one own-bridge one-time approval")
    check(asks.length === 1, "Tool permission was not asked exactly once")
    executed.push({ name, input: row.wrapped ? row.input.arguments ?? {} : row.input, text: row.text, completed: row.completed, start: row.start, done: row.done, wrapped: row.wrapped })
  }
  // Host calls carry the bridge's own ids, so a refused call that ran anyway shows only as one call too many.
  for (const name of refused)
    check(h.hostCalls.filter(call => call.client === client && call.name === name).length <= executed.filter(call => call.name === name).length, "Host received a call that Kiro refused")
  return executed
}

/** The providers stop first, then the other clients, each round within 15 s: 1 s to close sessions, 12 s to end by itself, 1 s per signal. So 30 s, plus a margin. */
export const SETTLE_MS = 35000

export class Harness {
  readonly root = process.env.KIRO_LIVE_ROOT!
  readonly cwd = join(this.root, "project")
  bridge = fileURLToPath(new URL("../../dist/mcp-bridge.mjs", import.meta.url))
  readonly wire: Array<{ client: ACPClient; method: string; params: any }> = []
  readonly updates: Array<{ client: ACPClient; sessionId: string; update: any }> = []
  readonly sessions: Array<{ client: ACPClient; params: any; reply: any }> = []
  readonly compacted: Array<{ client: ACPClient; sessionId: string }> = []
  canaries: string[] = []; readonly sightings: Array<{ client: ACPClient; canary: string }> = []
  readonly clients = new Set<ACPClient>(); readonly providers = new Set<KiroACPProvider>()
  readonly violations: string[] = []; readonly fallbacks: Array<{ text: string; reason?: string }> = []
  readonly tokens = { alpha: `ALPHA-${randomUUID()}`, beta: `BETA-${randomUUID()}`, large: `END-${randomUUID()}` }
  readonly report: Report
  readonly context = new AsyncLocalStorage<{ active: boolean; abort: AbortController }>()
  active = false; casePrompts = 0; caseLimit = 0; signal = new AbortController(); finished?: { step: Step; engine: "v2" | "v3" }
  allowedPermissions = 0
  readonly hostCalls: Array<{ client: ACPClient; name: string }> = []
  readonly approvals: Array<{ client: ACPClient; sessionId: string; callId: string; server: string }> = []
  readonly permissionAsks: Array<{ client: ACPClient; sessionId: string; callId: string }> = []
  /** Bounds one shutdown, and the wait for an ended case. */
  settleMs = SETTLE_MS
  private teardown: Promise<unknown> = Promise.resolve()
  private fallen = new WeakSet<ACPClient>()
  private pending = new WeakMap<ACPClient, Map<unknown, any>>()
  private undo: Array<() => void> = []
  private owned = new Map<number, string>()
  private agentSnapshots = new Map<string, string>()
  private control?: Promise<{ provider: KiroACPProvider; session: ACPSession; init: any; launches: Launch[] }>
  private baseline?: Promise<{ conversation: Conversation; result: Step; together: boolean; prompts: number; violations: number }>

  constructor(readonly options: Options, readonly sdk: typeof import("../../src/index")) {
    this.report = { engine: options.engine ?? "default", model: options.model, maxPrompts: options.maxPrompts, prompts: 0, cases: [], version: process.env.KIRO_LIVE_VERSION }
    this.observe()
  }
  save(): void {
    const path = process.env.KIRO_LIVE_REPORT!
    writeFileSync(`${path}.tmp`, JSON.stringify(this.report), { mode: 0o600 }); renameSync(`${path}.tmp`, path)
  }
  private observe(): void {
    const h = this, prototype = this.sdk.ACPClient.prototype as any
    const wrap = (name: string, replace: (original: Function) => Function) => {
      const original = prototype[name]; check(typeof original === "function", `Missing observation seam: ${name}`)
      prototype[name] = replace(original); this.undo.push(() => { prototype[name] = original })
    }
    const warn = console.warn
    console.warn = (...args: unknown[]) => {
      const text = args.map(String).join(" ")
      if (text.includes("using v2 instead")) {
        // The client that falls back has its reason before the warning, but its start has not settled yet.
        const falling = [...h.clients].filter(client => !h.fallen.has(client) && client.getEngineStatus().fallbackReason)
        h.fallbacks.push({ text, reason: falling.length === 1 ? falling[0]!.getEngineStatus().fallbackReason : undefined })
      }
      warn(...args)
    }
    this.undo.push(() => { console.warn = warn })
    wrap("start", original => function(this: ACPClient, ...args: any[]) {
      if (h.ended()) return Promise.reject(new CheckFailure("Case ended"))
      const started = original.apply(this, args)
      started.then(() => { if (this.getEngineStatus().fallbackReason) h.fallen.add(this) }, () => {})
      return started
    })
    wrap("sendRequest", original => function(this: ACPClient, method: string, params: any, ...rest: any[]) {
      h.clients.add(this)
      if (method === "session/prompt") {
        // Read active case/counters at the final send boundary, before bytes. No live option disables the cap; uncertainty rejects.
        const context = h.context.getStore()
        if (!h.active || !context?.active || context.abort.signal.aborted || h.report.prompts >= h.options.maxPrompts || h.casePrompts >= h.caseLimit)
          return Promise.reject(new CheckFailure("Prompt budget exhausted or case ended"))
        h.report.prompts++; h.casePrompts++; h.save()
        if (this.getEngineStatus().engine === "v3" && !this.sessionUsable(params.sessionId, "prompt")) h.violations.push("Prompt before confirmed own mode/tools")
      }
      h.wire.push({ client: this, method, params })
      if (h.wire.length > 10000) return Promise.reject(new CheckFailure("Wire bound exceeded"))
      const sent = original.call(this, method, params, ...rest)
      if (["session/new", "session/load"].includes(method)) sent.then((reply: any) => { h.sessions.push({ client: this, params, reply }) }, () => {})
      return sent
    })
    wrap("handleLine", original => function(this: ACPClient, line: string) {
      let message: any
      for (const canary of h.canaries) if (line.includes(canary)) h.sightings.push({ client: this, canary })
      try { message = JSON.parse(line) } catch { return original.call(this, line) }
      if (message.method === "session/request_permission") {
        let pending = h.pending.get(this); if (!pending) { pending = new Map(); h.pending.set(this, pending) }
        pending.set(message.id, message.params)
        const sessionId = message.params?.sessionId, callId = message.params?.toolCall?.toolCallId
        if (h.permissionAsks.some(ask => ask.client === this && ask.sessionId === sessionId && ask.callId === callId)) h.violations.push("Bridge call asked permission more than once")
        h.permissionAsks.push({ client: this, sessionId, callId })
      }
      const { status, update } = message.params ?? {}, kiro = update?.sessionUpdate === "session_info_update" ? update._meta?.kiro : undefined
      if (message.method === "_kiro.dev/compaction/status" ? (status?.type ?? status) === "completed" : kiro?.kind === "summarization_completed" && (kiro.summarization?.status ?? "success") === "success")
        h.compacted.push({ client: this, sessionId: message.params.sessionId })
      if (["session/update", "_kiro.dev/session/update"].includes(message.method) && message.params?.update) {
        h.updates.push({ client: this, sessionId: message.params.sessionId, update: message.params.update })
        if (h.updates.length > 10000) h.updates.shift()
      }
      return original.call(this, line)
    })
    wrap("sendResponse", original => function(this: ACPClient, id: unknown, result: any) {
      const request = h.pending.get(this)?.get(id)
      if (request) {
        h.pending.get(this)!.delete(id)
        const server = request._meta?.kiro?.mcpTool?.identity?.serverName ?? request._meta?.mcpToolIdentity?.serverName
        const own = (this as any).sessionMcpEntries.get(request.sessionId)?.some((entry: any) => entry.name === server)
        const selected = result?.outcome?.outcome === "selected"
        const option = request.options?.find((item: any) => (item.optionId ?? item.id) === result?.outcome?.optionId)
        if (selected && option?.kind !== "reject_once" && (!own || option?.kind !== "allow_once" || (this.getEngineStatus().engine === "v3" && !this.sessionUsable(request.sessionId, "approve"))))
          h.violations.push("Approval was not a ready exact-bridge one-time choice")
        if (this.getEngineStatus().engine === "v3" && request.options?.some((item: any) => !["allow_once", "reject_once", "reject_always"].includes(item.kind)))
          h.violations.push("v3 offered an always-allow or unknown permission option")
        if (own && selected && option?.kind === "allow_once") {
          h.allowedPermissions++; h.approvals.push({ client: this, sessionId: request.sessionId, callId: request.toolCall?.toolCallId, server })
        } else if (own) h.violations.push("Own bridge call was not approved once")
      }
      return original.call(this, id, result)
    })
    wrap("stop", original => function(this: ACPClient, ...args: any[]) { h.descendants(); return original.apply(this, args) })
  }
  private ended(): boolean { return this.context.getStore()?.active === false }
  provider(extra: Partial<KiroACPProviderSettings> = {}): KiroACPProvider {
    check(!this.ended(), "Case ended")
    const cwd = extra.cwd ?? this.cwd
    if (!this.agentSnapshots.has(cwd)) this.agentSnapshots.set(cwd, this.agentInventory(cwd))
    const provider = this.sdk.createKiroAcp({ cwd: this.cwd, ...(this.options.engine ? { engine: this.options.engine } : {}), agent: "live-check", effort: this.options.effort,
      agentPrompt: "Use only client tools. Follow the user. Never retry a failed tool. Keep answers short.", stall: { afterMs: 0 }, ...extra })
    this.providers.add(provider); this.clients.add(provider.getClient()); return provider
  }
  private agentInventory(cwd: string): string {
    const walk = (path: string): unknown => {
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat) return null
      if (stat.isSymbolicLink()) return ["link", readlinkSync(path)]
      if (stat.isDirectory()) return readdirSync(path).sort().map(name => [name, walk(join(path, name))])
      return stat.isFile() ? ["file", readFileSync(path).toString("base64")] : ["special"]
    }
    return JSON.stringify(walk(join(cwd, ".kiro/agents")))
  }
  checkWorkspaceAgents(): void {
    for (const [cwd, before] of this.agentSnapshots) check(this.agentInventory(cwd) === before, "Workspace agent files/backups changed")
  }
  faultEnvironment(fault: Fault): Record<string, string> {
    const bin = join(this.root, fault); mkdirSync(bin, { recursive: true, mode: 0o700 })
    writeFileSync(join(bin, "kiro-cli"), guardScript(fault), { mode: 0o700 })
    return { PATH: `${bin}:${process.env.PATH}` }
  }
  engine(client: ACPClient): "v2" | "v3" { return client.getEngineStatus().engine }
  /** Require observed v3 identity, not the bridge label; v2 uses its configured profile. */
  modeId(client: ACPClient, request?: any): string {
    if (this.engine(client) === "v2") {
      const label = client.getAgentName(); check(typeof label === "string" && !!label, "Missing v2 agent label"); return label
    }
    const params = request ?? this.wire.findLast(frame => frame.client === client && ["session/new", "session/load"].includes(frame.method))?.params
    const meta = params?._meta?.kiro, agents = meta?.customAgents, id = agents?.[0]?.id
    check(
      Array.isArray(agents) && agents.length === 1 && typeof id === "string" && /^kiro-acp-sdk-(?:[a-f0-9]{32}|toolless)$/.test(id) && meta.modeId === id,
      "Missing or malformed observed inline mode identity"
    )
    return id
  }
  async getControl() {
    check(!this.ended(), "Case ended")
    return this.control ??= (async () => {
      const before = argv().length, provider = this.provider(), init = await provider.getClient().start()
      const session = await provider.getClient().createSession(); return { provider, session, init, launches: argv().slice(before).filter(row => row.args[0] === "acp" && !row.fault) }
    })()
  }
  conversation(text: string, provider = this.provider(), affinity = `live-${randomUUID()}`): Conversation {
    return { provider, model: provider(this.options.model), prompt: [user(text)], headers: { "x-session-affinity": affinity, "x-opencode-session-id": affinity } }
  }
  async step(c: Conversation, onPart?: (part: LanguageModelV3StreamPart) => void, offered = tools): Promise<Step> {
    const result = await c.model.doStream({ headers: c.headers, prompt: c.prompt, tools: offered, abortSignal: (this.context.getStore()?.abort ?? this.signal).signal })
    const step: Step = { text: "", calls: [], errors: [] }
    for await (const part of result.stream) {
      onPart?.(part)
      if (part.type === "text-delta") step.text += part.delta
      if (part.type === "tool-call") { step.calls.push(part); this.hostCalls.push({ client: c.provider.getClient(), name: part.toolName }) }
      if (part.type === "finish") step.finish = part
      if (part.type === "error") step.errors.push(part.error)
    }
    return step
  }
  results(c: Conversation, step: Step, interrupted = false): void {
    c.prompt.push({ role: "assistant", content: step.calls.map(call => ({ type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) })) })
    c.prompt.push({ role: "tool", content: step.calls.map(call => {
        check(call.toolName in this.tokens, "Unexpected host tool")
        const value = call.toolName === "large" ? `${"archive record\n".repeat(5800)}END_MARKER=${this.tokens.large}` : this.tokens[call.toolName as keyof typeof this.tokens]
        return {
          type: "tool-result",
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          output: { type: interrupted ? "error-text" as const : "text" as const, value: interrupted ? "Interrupted by host" : value }
        }
      }) })
  }
  async turn(c: Conversation, first?: Step): Promise<Step> {
    let step = first ?? await this.step(c)
    for (let i = 0; step.calls.length; i++) { check(i < 4 && !step.errors.length, "Tool loop exceeded limit or failed"); this.results(c, step); step = await this.step(c) }
    check(!step.errors.length && step.finish?.finishReason.unified === "stop", "Turn did not finish successfully"); check(!this.ended(), "Case ended")
    c.prompt.push({ role: "assistant", content: [{ type: "text", text: step.text }] }); this.finished = { step, engine: this.engine(c.provider.getClient()) }; return step
  }
  async getBaseline() {
    check(!this.ended(), "Case ended")
    return this.baseline ??= (async () => {
      const conversation = this.conversation("In ONE response call alpha and beta once each in parallel. Load schemas if deferred. Then reply with both exact results only.")
      const prompts = this.report.prompts, violations = this.violations.length, first = await this.step(conversation)
      const together = first.calls.some(call => call.toolName === "alpha") && first.calls.some(call => call.toolName === "beta")
      const result = await this.turn(conversation, first)
      check(result.text.includes(this.tokens.alpha) && result.text.includes(this.tokens.beta), "Tool results lost")
      return { conversation, result, together, prompts: this.report.prompts - prompts, violations }
    })()
  }
  parallelDetail(baseline: Awaited<ReturnType<Harness["getBaseline"]>>): string {
    // Read complete session observations before the verdict; missing ownership/one-time proof refuses, irrespective of scheduling or wrappers.
    const { conversation, result, together, prompts } = baseline, client = conversation.provider.getClient(), sid = this.promptedSession(conversation)
    check(prompts === 1, "Baseline used more than one prompt")
    check(result.text.includes(this.tokens.alpha) && result.text.includes(this.tokens.beta), "Tool results lost")
    check(!this.violations.slice(baseline.violations).length, "Policy violation since the baseline began")
    const executed = bridgeCalls(this, client, sid)
    check(executed.some(call => call.name === "alpha") && executed.some(call => call.name === "beta"), "Missing baseline bridge calls")
    const known = executed.every(call => call.start !== undefined && call.done !== undefined)
    const overlapped = known ? executed.some(a => executed.some(b => a !== b && a.start! < b.start! && b.start! < a.done!)) : "unknown"
    return `One prompt; own-bridge calls approved once; both results delivered; overlapped=${overlapped}; sameHostStep=${together}; wrappedCalls=${executed.filter(call => call.wrapped).length}`
  }
  promptedSession(c: Conversation): string {
    const sid = this.wire.filter(frame => frame.method === "session/prompt" && frame.client === c.provider.getClient()).at(-1)?.params.sessionId
    check(typeof sid === "string", "No prompted session"); return sid
  }
  mapping(affinity: string, id: string, engine: "v2" | "v3", agentName: string, prefix: LanguageModelV3Prompt = []): string {
    const directory = join(process.env.XDG_DATA_HOME!, "kiro-acp-ai-provider/sessions", createHash("md5").update(this.cwd).digest("hex").slice(0, 8))
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const path = join(directory, `${affinity}.json`)
    writeFileSync(path, JSON.stringify({ kiroSessionId: id, lastUsed: Date.now(), engine, agentName }), { mode: 0o600 })
    writeFileSync(join(directory, `${affinity}.prompt.json`), JSON.stringify({ hashes: this.sdk.hashPromptMessages(prefix), lastUsed: Date.now() }), { mode: 0o600 })
    return path
  }
  async waitUntil(predicate: () => boolean, ms = 2000): Promise<void> {
    const end = Date.now() + ms
    do { if (predicate()) return; await Bun.sleep(25) } while (Date.now() < end)
    throw new CheckFailure("Condition did not settle")
  }
  private rows() {
    return execFileSync("ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8", timeout: 2000 }).split("\n").flatMap(line => {
      const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line); return m ? [{ pid: Number(m[1]), parent: Number(m[2]), command: m[3]! }] : []
    })
  }
  descendants(root = process.pid) {
    const rows = this.rows(), found: typeof rows = [], pending = [root]
    while (pending.length) {
      const parent = pending.shift()
      for (const row of rows.filter(row => row.parent === parent)) { found.push(row); pending.push(row.pid) }
    }
    const owned = found.filter(row => !/^(?:\S*\/)?ps\s/.test(row.command))
    for (const row of owned) this.owned.set(row.pid, row.command)
    return owned
  }
  killClient(client: ACPClient): void {
    const child = (client as any).process; check(child?.pid, "No owned process")
    for (const row of this.descendants(child.pid).reverse()) try { process.kill(row.pid, "SIGKILL") } catch {}
    child.kill("SIGKILL")
  }
  async shutdown(): Promise<void> {
    this.control = this.baseline = undefined
    const work = this.teardown.then(async () => [
      ...await Promise.allSettled([...this.providers].map(p => p.shutdown())), ...await Promise.allSettled([...this.clients].map(c => c.stop()))
    ])
    this.teardown = work
    check((await bounded(work, this.settleMs)).every(stop => stop.status === "fulfilled"), "A client could not be stopped")
  }
  residue() {
    this.descendants()
    const processes = this.rows().filter(row => this.owned.get(row.pid) === row.command).length
    const directory = join(process.env.TMPDIR!, "kiro-acp")
    return { processes, tools: existsSync(directory) ? readdirSync(directory).filter(name => name.endsWith(".json")).length : 0 }
  }
  async close(): Promise<void> {
    this.active = false; this.signal.abort()
    try { await this.shutdown(); await this.waitUntil(() => this.residue().processes === 0); check(this.residue().tools === 0, "Tools files remain"); this.checkWorkspaceAgents() }
    finally {
      for (const row of this.rows()
        .filter(row => this.owned.get(row.pid) === row.command)
        .reverse())
        try {
          process.kill(row.pid, "SIGKILL")
        } catch {}; for (const undo of this.undo.reverse()) undo()
    }
  }
}

/** Run cases one after another; a case that fails must settle, with its shutdown and processes, before the next one starts. */
export async function runCases(h: Harness, selected: Case[]): Promise<void> {
  let unsettled: string | undefined
  for (const item of selected) {
    if (unsettled) {
      h.report.cases.push({ name: item.name, result: "FAIL", detail: `not run: ${unsettled} did not end cleanly`, prompts: 0 }); h.save(); continue
    }
    h.active = true; h.casePrompts = 0; h.caseLimit = item.prompts; h.signal = new AbortController()
    const context = { active: true, abort: h.signal }, used = h.report.prompts, violations = h.violations.length, finished = h.finished
    const work = h.context.run(context, async () => item.run(h))
    try {
      const detail = await bounded(work, h.options.timeout)
      h.checkWorkspaceAgents()
      check(h.violations.length === violations, h.violations.slice(violations).join("; "))
      h.report.cases.push({ name: item.name, result: "PASS", detail, prompts: h.report.prompts - used })
    } catch (error) {
      context.active = false; h.active = false; h.finished = finished; context.abort.abort()
      const stopped = await h.shutdown().then(() => true, () => false)
      const settled = await bounded(work.then(() => {}, () => {}), h.settleMs).then(() => true, () => false)
      const gone = await h.waitUntil(() => h.residue().processes === 0).then(() => true, () => false)
      const left = !settled ? "its work did not end" : !stopped ? "its clients did not stop" : !gone ? "its processes are still running" : undefined
      if (left) unsettled = item.name
      const policy = h.violations.slice(violations)
      const detail = policy.join("; ") || (error instanceof CheckFailure || error instanceof CheckSkip ? error.message : "SDK/protocol failure; isolate with --only")
      h.report.cases.push({
        name: item.name,
        result: error instanceof CheckSkip && !policy.length && !left ? "SKIP" : "FAIL",
        detail: left ? `${detail}; ${left}` : detail,
        prompts: h.report.prompts - used
      })
    } finally { context.active = false; h.active = false; h.canaries = []; h.save() }
  }
}

export async function runChecks(options: Options, selected: Case[]): Promise<void> {
  const sdk: typeof import("../../src/index") = await import(new URL("../../dist/index.js", import.meta.url).href)
  const h = new Harness(options, sdk)
  try {
    check(process.env.KIRO_LIVE_AUTHENTICATED === "1", "Real-home guarded whoami required")
    await runCases(h, selected)
  } finally {
    await h.close().catch(() => { h.report.cases.push({ name: "cleanup", result: "FAIL", detail: "Shutdown left processes/files or timed out", prompts: 0 }) })
    h.save(); if (h.report.cases.some(row => row.result === "FAIL")) process.exitCode = 1
  }
}

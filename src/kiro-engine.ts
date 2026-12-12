import type { ACPClient, ACPClientOptions, ACPSession, PermissionRequest, PermissionOption, EffortOptionsResult, Model, AvailableTool, SessionMetadata, SessionUpdate, SessionConfigOption } from "./acp-client"
import { generateToollessAgentConfig } from "./agent-config"
import { KiroACPError, KiroACPConnectionError, KIRO_MODE_REASON, KIRO_SESSION_RESTORE_REASON, KIRO_BRIDGE_REASON } from "./acp-errors"
import { isAbsolute, join } from "node:path"
import { kiroChatLogPath } from "./kiro-log-hint"

export interface KiroEngine {
  readonly id: "v2" | "v3"
  readonly scopedTools: boolean
  readonly toolDebounceMs: number
  launchArgs(options: ACPClientOptions, agentName?: string, pinEngine?: boolean): string[]
  checkInitialize(result: unknown): string | undefined
  logDir(result: unknown): string | undefined
  agentConfig(options: { name: string; prompt?: string; model?: string }): Record<string, unknown>
  newSessionParams(cwd: string, mcpServers: unknown[], agentName?: string): Record<string, unknown>
  loadParams(sessionId: string, cwd: string, mcpServers: unknown[], agentName?: string): Record<string, unknown>
  isMissingSession(error: unknown, sessionId: string): boolean
  isHeldElsewhere(error: unknown): boolean
  stallLog(logDir?: string): { path: string; format: "text" | "jsonl" } | undefined
  checkSessionMode(session: ACPSession, agentName?: string): void
  permissionServerName(request: PermissionRequest): unknown
  permissionOptionAllowed(option: PermissionOption): boolean
  config?: {
    updateSession(session: ACPSession): void
    effortOptions(session: ACPSession): EffortOptionsResult | undefined
    supportsEffort(session: ACPSession): boolean | undefined
    listModels(session: ACPSession): Array<Model & EffortOptionsResult>
  }
  mapNotification?(method: string, params: Record<string, unknown>): EngineNotification | undefined
  isInternalToolCall?(update: SessionUpdate): boolean
  historyCommand?(command: string, sessionId: string): { kind: "clear" } | { kind: "compact"; method: string; params: { sessionId: string } } | undefined
}

type EngineNotification =
  | { kind: "malformed"; sessionId: string }
  | { kind: "bridgeStatus"; sessionId: string; servers: Array<{ name: string; status: string }> }
  | { kind: "tools"; sessionId: string; tools: AvailableTool[]; tags: unknown[] }
  | { kind: "modeNotFound"; sessionId: string; requestedAgent: unknown }
  | { kind: "turn"; sessionId: string; metadata: Partial<SessionMetadata>; replay: boolean }
  | { kind: "usage"; sessionId: string; metering: SessionMetadata["meteringUsage"] }
  | { kind: "context"; sessionId: string; percentage: number; contextWindow?: number }
  | { kind: "config"; sessionId: string; configOptions: SessionConfigOption[] }
  | { kind: "mode"; sessionId: string; modeId: unknown }

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function creditMetering(value: unknown): SessionMetadata["meteringUsage"] {
  if (!Array.isArray(value)) return undefined
  const entries = value.filter((entry) => record(entry) && entry.unit === "credit" &&
    typeof entry.usage === "number" && Number.isFinite(entry.usage) && entry.usage >= 0)
  if (entries.length === 0) return undefined
  const total = entries.reduce((sum, entry) => sum + entry.usage, 0)
  return Number.isFinite(total) ? [{ unit: "credit", unitPlural: "credits", value: total }] : undefined
}

function configOption(session: ACPSession, id: string): SessionConfigOption | undefined {
  return Array.isArray(session.configOptions) ? session.configOptions.find((option) => record(option) && option.id === id) : undefined
}

function configValues(session: ACPSession, id: string): SessionConfigOption["options"] {
  const options = configOption(session, id)?.options
  return Array.isArray(options) ? options.filter((option) => record(option) &&
    typeof option.value === "string" && option.value.length > 0) : []
}

export class KiroModeError extends KiroACPError {
  constructor() { super("Kiro did not activate the configured agent mode", -1, { reason: KIRO_MODE_REASON }) }
}

interface V3InitializeResult { agentCapabilities: Record<string, unknown> }
export class KiroSessionRestoreError extends KiroACPError {
  constructor(readonly sessionId: string) { super("Could not restore the configured agent mode", -1, { reason: KIRO_SESSION_RESTORE_REASON }) }
}

export class KiroBridgeError extends KiroACPError {
  constructor(readonly sessionId: string) { super("The session's host-tool bridge disconnected", -1, { reason: KIRO_BRIDGE_REASON }) }
}

export const v2Engine: KiroEngine = {
  id: "v2",
  scopedTools: false,
  toolDebounceMs: 100,
  launchArgs(options, agentName, pinEngine = true) {
    const args = ["acp", ...(pinEngine ? ["--agent-engine", "v2"] : [])]
    if (agentName) args.push("--agent", agentName)
    if (options.trustAllTools) args.push("--trust-all-tools")
    return args
  },
  checkInitialize(result) {
    if (!result || typeof result !== "object" || !("agentInfo" in result)) {
      return "Invalid response from initialize: missing agentInfo"
    }
  },
  logDir() { return undefined },
  agentConfig: generateToollessAgentConfig,
  newSessionParams(cwd, mcpServers) { return { cwd, mcpServers } },
  loadParams(sessionId, cwd, mcpServers) { return { sessionId, cwd, mcpServers } },
  isMissingSession() { return true },
  isHeldElsewhere() { return false },
  stallLog() { return { path: kiroChatLogPath(), format: "text" } },
  checkSessionMode() {},
  permissionServerName(request) { return request?._meta?.mcpToolIdentity?.serverName },
  permissionOptionAllowed() { return true },
}

export const v3Engine: KiroEngine = {
  ...v2Engine,
  id: "v3",
  scopedTools: true,
  toolDebounceMs: 1500,
  launchArgs() { return ["acp", "--agent-engine", "v3"] },
  checkInitialize(result) {
    const capabilities = (result as V3InitializeResult | null)?.agentCapabilities
    if (!result || typeof result !== "object" || !capabilities ||
      typeof capabilities !== "object" || Array.isArray(capabilities)) {
      return "Invalid response from initialize: missing agentCapabilities"
    }
  },
  logDir(result) {
    const meta = (result as V3InitializeResult).agentCapabilities._meta as { kiro?: { logging?: { logDir?: unknown } } } | undefined
    const logDir = meta?.kiro?.logging?.logDir
    return typeof logDir === "string" ? logDir : undefined
  },
  agentConfig(options) {
    return { ...generateToollessAgentConfig(options), tools: [`@${options.name}-tools-*`], permissions: { rules: [] } }
  },
  newSessionParams(cwd, mcpServers, agentName) {
    return { cwd, mcpServers, ...(agentName ? { _meta: { kiro: { modeId: agentName } } } : {}) }
  },
  loadParams(sessionId, cwd, mcpServers, agentName) {
    return { sessionId, cwd, mcpServers, _meta: { kiro: {
      ...(agentName ? { modeId: agentName } : {}), requireExisting: true,
    } } }
  },
  isMissingSession(error, sessionId) {
    if (error instanceof KiroModeError || error instanceof KiroACPConnectionError) return false
    const response = error as { code?: unknown; message?: unknown; data?: { errorType?: unknown } } | null
    if (response?.code === -32000 && response.data?.errorType === "SessionNotFoundError") return true
    if (typeof response?.message === "string" && /not found/i.test(response.message)) return true
    return true
  },
  isHeldElsewhere(error) {
    if (typeof error !== "object" || error === null) return false
    const response = error as { code?: unknown; data?: { errorType?: unknown } }
    return response.code === -32000 && response.data?.errorType === "SessionHeldElsewhereError"
  },
  stallLog(logDir) {
    return logDir && isAbsolute(logDir) ? { path: join(logDir, "kiro.log"), format: "jsonl" } : undefined
  },
  checkSessionMode(session, agentName) {
    if (agentName && session.modes?.currentModeId !== agentName) throw new KiroModeError()
  },
  permissionServerName(request) {
    const kiro = request?._meta?.kiro as { mcpTool?: { identity?: { serverName?: unknown } } } | undefined
    return kiro?.mcpTool?.identity?.serverName
  },
  permissionOptionAllowed(option) {
    const id = option.optionId ?? option.id
    const kind = option.kind ?? id
    return (kind === "allow_once" && (id === "accept" || id === "allow_once")) ||
      (kind === "reject_once" && (id === "reject" || id === "reject_once"))
  },
  config: {
    updateSession(session) {
      const model = configOption(session, "model")
      session.models = {
        currentModelId: typeof model?.currentValue === "string" ? model.currentValue : "",
        availableModels: configValues(session, "model").map((option) => ({
          modelId: option.value, name: typeof option.name === "string" ? option.name : option.value,
          ...(typeof option.description === "string" ? { description: option.description } : {}),
        })),
      }
    },
    effortOptions(session) {
      const effort = configOption(session, "effortLevel")
      if (!effort) return undefined
      const runtimeEfforts = [...new Set(configValues(session, "effortLevel").map((option) => option.value))]
      return { runtimeEfforts, ...(runtimeEfforts.includes(effort.currentValue) ? { baselineEffort: effort.currentValue } : {}) }
    },
    supportsEffort(session) {
      const model = configOption(session, "model")
      const value = configValues(session, "model").find((option) => option.value === model?.currentValue)
      const supports = value?._meta?.kiro?.hasEffort
      return typeof supports === "boolean" ? supports : undefined
    },
    listModels(session) {
      return configValues(session, "model").map((option) => {
        const meta = option._meta?.kiro
        const runtimeEfforts = meta?.hasEffort === true && Array.isArray(meta.effortLevels)
          ? [...new Set(meta.effortLevels.filter((value) => typeof value === "string" && value.length > 0))] : []
        const baseline = meta?.defaultEffortLevel
        return {
          modelId: option.value, name: typeof option.name === "string" ? option.name : option.value,
          ...(typeof option.description === "string" ? { description: option.description } : {}),
          runtimeEfforts,
          ...(baseline !== undefined && runtimeEfforts.includes(baseline) ? { baselineEffort: baseline } : {}),
        }
      })
    },
  },
  mapNotification(method, params) {
    const sessionId = params.sessionId
    if (typeof sessionId !== "string") return undefined
    if (method === "_kiro/mcp/status") {
      if (!Array.isArray(params.servers) || params.servers.some(server => !record(server) || typeof server.name !== "string" || typeof server.status !== "string")) return { kind: "malformed", sessionId }
      return { kind: "bridgeStatus", sessionId, servers: params.servers as Array<{ name: string; status: string }> }
    }
    if (method === "_kiro/customAgent/not_found") return { kind: "modeNotFound", sessionId, requestedAgent: params.requestedAgent }
    if (method === "_kiro/tools/didChange") {
      if (!Array.isArray(params.tags) || params.tags.some(entry => typeof entry !== "string" && (!record(entry) || typeof entry.tag !== "string"))) return { kind: "malformed", sessionId }
      const tools: AvailableTool[] = []
      for (const entry of params.tags) {
        if (typeof entry !== "string" && !record(entry)) continue
        const tag = typeof entry === "string" ? entry : entry.tag
        const match = typeof tag === "string" ? /^@([^/]+)\/(.+)$/.exec(tag) : null
        if (match) tools.push({ name: match[2]!, source: `mcp:${match[1]}`,
          ...(record(entry) && typeof entry.description === "string" ? { description: entry.description } : {}),
        })
      }
      return { kind: "tools", sessionId, tools, tags: Array.isArray(params.tags) ? params.tags : [] }
    }
    if (method !== "session/update" && method !== "_kiro.dev/session/update") return undefined
    const update = record(params.update) ? params.update : undefined
    if (update?.sessionUpdate === "config_option_update") {
      if (!Array.isArray(update.configOptions)) return { kind: "malformed", sessionId }
      const options = update.configOptions.filter(record)
      const invalid = options.length !== update.configOptions.length || options.some(option => typeof option.id !== "string" ||
        (["mode", "model", "effortLevel"].includes(option.id) && typeof option.currentValue !== "string") ||
        (option.options !== undefined && (!Array.isArray(option.options) || option.options.some(value => !record(value)))))
      if (invalid) return { kind: "malformed", sessionId }
      return { kind: "config", sessionId, configOptions: options as unknown as SessionConfigOption[] }
    }
    if (update?.sessionUpdate === "current_mode_update") {
      if (typeof update.currentModeId !== "string" || update.currentModeId.length === 0) return { kind: "malformed", sessionId }
      return { kind: "mode", sessionId, modeId: update.currentModeId }
    }
    if (update?.sessionUpdate !== "session_info_update") return undefined
    const kiro = record(update._meta) && record(update._meta.kiro) ? update._meta.kiro : undefined
    if (!kiro) return undefined
    if (kiro.kind === "turn_completion") {
      const elapsed = kiro.elapsedTime
      return { kind: "turn", sessionId, replay: kiro.replay === true, metadata: {
        meteringUsage: creditMetering(kiro.promptTurnSummaries),
        turnDurationMs: typeof elapsed === "number" && Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : undefined,
      } }
    }
    if (kiro.kind === "session_usage") return { kind: "usage", sessionId, metering: creditMetering(kiro.credits) }
    if (kiro.kind === "context_usage") {
      const usage = (record(kiro.contextUsage) ? kiro.contextUsage.usagePercentage : undefined) ?? kiro.usagePercentage
      const breakdown = kiro.breakdown
      const entries = record(breakdown) || Array.isArray(breakdown) ? Object.values(breakdown).filter(record) as Array<{ tokens?: number; percent?: number }> : []
      const best = entries.filter((item) => item && typeof item.tokens === "number" && item.tokens > 0 && typeof item.percent === "number" && item.percent > 0).sort((a, b) => b.percent! - a.percent!)[0]
      const inferred = best ? Math.round(best.tokens! * 100 / best.percent!) : undefined
      const contextWindow = inferred && Number.isSafeInteger(inferred) ? inferred : undefined
      if (typeof usage === "number" && Number.isFinite(usage) && usage >= 0) return { kind: "context", sessionId, percentage: usage, contextWindow }
    }
  },
  isInternalToolCall(update) {
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return false
    const kiro = (update._meta as { kiro?: Record<string, unknown> } | undefined)?.kiro
    if (kiro && typeof kiro === "object" && "serverName" in kiro) return false
    const input = update.rawInput
    return typeof input === "object" && input !== null && !Array.isArray(input) &&
      Object.keys(input).length === 1 && typeof (input as { id?: unknown }).id === "string" &&
      (input as { id: string }).id.startsWith("tool::")
  },
  historyCommand(command, sessionId) {
    if (command === "compact") return { kind: "compact", method: "_kiro/session/compact", params: { sessionId } }
    if (command === "clear") return { kind: "clear" }
  },
}

const clientEngines = new WeakMap<ACPClient, KiroEngine>()
export function bindEngine(client: ACPClient, engine: KiroEngine): void { clientEngines.set(client, engine) }
export function engineFor(client: ACPClient): KiroEngine { return clientEngines.get(client) ?? v2Engine }

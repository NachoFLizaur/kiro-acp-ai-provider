import type {
  ACPClient,
  ACPClientOptions,
  ACPSession,
  AcpStdioMcpServer,
  PermissionOption,
  PermissionRequest,
  SessionUpdate,
  SessionConfigOption,
  EffortOptionsResult,
  Model,
  SessionMetadata
} from "./acp-client"
import { createHash } from "node:crypto"
import { isAbsolute, join } from "node:path"
import { generateToollessAgentConfig } from "./agent-config"
import { kiroChatLogPath } from "./kiro-log-hint"
import { KiroACPError, KiroModeError } from "./acp-errors"
import type { V3SessionEvent } from "./v3-session-registry"
import { v3StallUpdate } from "./stall-signals"
export { KiroModeError } from "./acp-errors"

export interface KiroEngine {
  readonly id: "v2" | "v3"
  readonly scopedTools: boolean
  readonly toolDebounceMs: number
  checkInitialize(result: unknown): string | undefined
  logDir(result: unknown): string | undefined
  stallLog(logDir?: string): { path: string; format: "text" | "jsonl" } | undefined
  stallUpdate?(method: string, params: Record<string, unknown>): SessionUpdate | undefined
  usageEvent?(update: SessionUpdate): KiroUsageEvent | undefined
  historyCommand?(
    command: string,
    sessionId: string
  ): { kind: "clear" } | { kind: "compact"; method: string; params: { sessionId: string } } | undefined
  newSessionParams(options: ACPClientOptions, mcpServers: AcpStdioMcpServer[]): Record<string, unknown>
  loadParams(sessionId: string, options: ACPClientOptions, mcpServers: AcpStdioMcpServer[]): Record<string, unknown>
  checkSessionMode(session: ACPSession, options: ACPClientOptions): void
  permissionServerName(request: PermissionRequest): unknown
  permissionOptionAllowed?(option: PermissionOption): boolean
  sessionEvent?(method: string, params: Record<string, unknown>): V3SessionEvent | undefined
  isInternalToolCall?(update: SessionUpdate): boolean
  config?: {
    updateSession(session: ACPSession): void
    catalogReady(session: ACPSession): boolean
    effortOptions(session: ACPSession): EffortOptionsResult | undefined
    supportsEffort(session: ACPSession): boolean | undefined
    listModels(session: ACPSession): Array<Model & EffortOptionsResult>
  }
}

type KiroUsageEvent =
  | { kind: "turn"; metadata: Partial<SessionMetadata>; replay: boolean }
  | { kind: "usage"; metering: SessionMetadata["meteringUsage"] }
  | { kind: "context"; percentage: number; contextWindow?: number }

// Validate before summing so invalid or overflowing reports leave credits unknown.
function creditMetering(value: unknown): SessionMetadata["meteringUsage"] {
  if (!Array.isArray(value)) return
  const entries = value.filter(entry => record(entry) && entry.unit === "credit")
  if (!entries.length || !entries.every(entry => Number.isFinite(entry.usage) && entry.usage >= 0)) return
  const total = entries.reduce((sum, entry) => sum + entry.usage, 0)
  return Number.isFinite(total) ? [{ unit: "credit", unitPlural: "credits", value: total }] : undefined
}

export const v2Engine: KiroEngine = {
  id: "v2",
  scopedTools: false,
  toolDebounceMs: 100,
  checkInitialize(result) {
    if (!result || typeof result !== "object" || !("agentInfo" in result)) {
      return "Invalid response from initialize: missing agentInfo"
    }
  },
  logDir() { return undefined },
  stallLog() { return { path: kiroChatLogPath(), format: "text" } },
  newSessionParams(options, mcpServers) { return { cwd: options.cwd, mcpServers } },
  loadParams(sessionId, options, mcpServers) { return { sessionId, cwd: options.cwd, mcpServers } },
  checkSessionMode() {},
  permissionServerName(request) { return request?._meta?.mcpToolIdentity?.serverName },
}

export class KiroV3CompatibilityError extends KiroACPError {
  constructor(readonly compatibilityCause: string) {
    super(`Kiro v3 unavailable: ${compatibilityCause}`, -1, { reason: "v3-unsupported" })
  }
}

/** Return a deterministic identity, independent of the per-process bridge name. */
export function inlineAgentId(options: Pick<ACPClientOptions, "agent" | "privateSessionCwd">): string {
  return options.agent && !options.privateSessionCwd
    ? `kiro-acp-sdk-${createHash("sha256").update(options.agent).digest("hex").slice(0, 32)}`
    : "kiro-acp-sdk-toolless"
}

/** Supply a nonempty prompt so session-local agents never need workspace instructions. */
export function inlineAgent(options: ACPClientOptions, mcpServers: AcpStdioMcpServer[]): Record<string, unknown> {
  return {
    id: inlineAgentId(options),
    description: "Client-provided SDK agent",
    prompt: options.agentPrompt?.trim()
      ? options.agentPrompt
      : `${generateToollessAgentConfig({}).prompt} Use only the tools supplied by the client.`,
    tools: mcpServers.map(server => `@${server.name}`),
    includeMcpJson: false,
    mcpServers: {},
    permissions: {
      rules: [
        "builtin",
        "fs_read",
        "fs_write",
        "shell",
        "web_fetch",
        "web_search",
        "subagent",
        "skill",
        "power",
        "context"
      ]
        .map(capability => ({ capability, effect: "deny" })) },
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function configValues(session: ACPSession, id: string): NonNullable<SessionConfigOption["options"]> {
  const values = session.configOptions?.find(option => option.id === id)?.options
  return Array.isArray(values)
    ? values.filter(value => record(value) && typeof value.value === "string" && !!value.value)
    : []
}

export const SESSION_CONFIG_LIMITS = Object.freeze({
  entries: 1024,
  bytes: 1_048_576,
  retainedBytes: 262_144,
  options: 512
})

function consumedConfig(input: SessionConfigOption[]): SessionConfigOption[] {
  if (
    input.length > SESSION_CONFIG_LIMITS.entries ||
    Buffer.byteLength(JSON.stringify(input)) > SESSION_CONFIG_LIMITS.retainedBytes
  )
    throw new KiroModeError("config-overflow")
  let count = 0
  return input.filter(option => ["mode", "model", "effortLevel"].includes(option.id)).map(option => {
    const result: SessionConfigOption = { id: option.id, currentValue: option.currentValue }
    if (Array.isArray(option.options)) {
      count += option.options.length
      if (count > SESSION_CONFIG_LIMITS.options) throw new KiroModeError("config-overflow")
      result.options = option.options.filter(value => record(value) && typeof value.value === "string").map(value => {
        const meta = value._meta?.kiro
        return { value: value.value, ...(typeof value.name === "string" ? { name: value.name } : {}),
          ...(typeof value.description === "string" ? { description: value.description } : {}),
          ...(record(meta) ? { _meta: { kiro: {
                ...(typeof meta.hasEffort === "boolean" ? { hasEffort: meta.hasEffort } : {}),
                ...(Array.isArray(meta.effortLevels)
                  ? {
                    effortLevels: meta.effortLevels.filter(
                      (level): level is string => typeof level === "string"
                    )
                  }
                  : {}),
                ...(typeof meta.defaultEffortLevel === "string" ? { defaultEffortLevel: meta.defaultEffortLevel } : {}),
              } } } : {}),
        }
      })
    }
    return result
  })
}

/** Check projected budgets before replacement so overflow cannot grow cached configuration. */
export function mergeSessionConfig(
  previous: SessionConfigOption[],
  incoming: SessionConfigOption[]
): SessionConfigOption[] {
  const options = new Map(consumedConfig(previous).map(option => [option.id, option]))
  const model = incoming.find(option => option.id === "model")
  if (model && model.currentValue !== options.get("model")?.currentValue) options.delete("effortLevel")
  for (const option of consumedConfig(incoming)) options.set(option.id, { ...options.get(option.id), ...option })
  const result = [...options.values()]
  if (
    Buffer.byteLength(JSON.stringify(result)) > SESSION_CONFIG_LIMITS.retainedBytes ||
    result.reduce((sum, option) => sum + (option.options?.length ?? 0), 0) > SESSION_CONFIG_LIMITS.options
  )
    throw new KiroModeError("config-overflow")
  return result
}

/** Check both mode fields before caching so inconsistent replies cannot authorize a session. */
export function checkInlineSessionMode(session: ACPSession, expected: string): void {
  if (session.modes?.currentModeId !== expected) throw new KiroModeError("reply-mode-mismatch")
  const modes = Array.isArray(session.configOptions)
    ? session.configOptions.filter(option => option?.id === "mode")
    : []
  if (modes.length !== 1 || modes[0]?.currentValue !== expected) throw new KiroModeError("reply-config-mismatch")
}

export const v3Engine: KiroEngine = {
  id: "v3",
  scopedTools: true,
  toolDebounceMs: 1500,
  historyCommand(command, sessionId) {
    if (command === "clear") return { kind: "clear" }
    if (command === "compact") return { kind: "compact", method: "_kiro/session/compact", params: { sessionId } }
  },
  // Require the process's advertised absolute path before reads so uncertain paths disable hints.
  logDir(result) {
    if (!record(result) || !record(result.agentCapabilities)) return
    const meta = result.agentCapabilities._meta
    const kiro = record(meta) && record(meta.kiro) ? meta.kiro : undefined
    const logDir = kiro && record(kiro.logging) ? kiro.logging.logDir : undefined
    return typeof logDir === "string" && isAbsolute(logDir) ? logDir : undefined
  },
  stallLog(logDir) {
    return logDir && isAbsolute(logDir) ? { path: join(logDir, "kiro.log"), format: "jsonl" } : undefined
  },
  stallUpdate: v3StallUpdate,
  usageEvent(update) {
    if (update.sessionUpdate !== "session_info_update") return
    const kiro = record(update._meta) && record(update._meta.kiro) ? update._meta.kiro : undefined
    if (!kiro) return
    if (kiro.kind === "turn_completion") return { kind: "turn", replay: kiro.replay === true, metadata: {
        meteringUsage: creditMetering(kiro.promptTurnSummaries),
        turnDurationMs:
          typeof kiro.elapsedTime === "number" && Number.isFinite(kiro.elapsedTime) && kiro.elapsedTime >= 0
            ? kiro.elapsedTime
            : undefined,
      } }
    if (kiro.kind === "session_usage") return { kind: "usage", metering: creditMetering(kiro.credits) }
    if (kiro.kind === "context_usage") {
      const usage = (record(kiro.contextUsage) ? kiro.contextUsage.usagePercentage : undefined) ?? kiro.usagePercentage
      const total = record(kiro.breakdown) && record(kiro.breakdown.total) ? kiro.breakdown.total : undefined
      // Check for a full-capacity total before estimating so rounded shares leave capacity unknown.
      const contextWindow =
        total?.percent === 100 &&
          typeof total.tokens === "number" &&
          Number.isSafeInteger(total.tokens) &&
          total.tokens > 0
          ? total.tokens
          : undefined
      if (typeof usage === "number" && Number.isFinite(usage) && usage >= 0)
        return { kind: "context", percentage: usage, contextWindow }
    }
  },
  checkInitialize(result) {
    // Check initialize before probing so malformed or incomplete capabilities refuse v3 startup.
    if (!record(result) || result.protocolVersion !== 1 || !record(result.agentCapabilities)) {
      return "malformed initialize reply"
    }
    const capabilities = result.agentCapabilities
    const meta = record(capabilities._meta) && record(capabilities._meta.kiro) ? capabilities._meta.kiro : undefined
    const sessions = capabilities.sessionCapabilities
    if (capabilities.loadSession !== true) return "unsupported session operation: loadSession missing"
    if (meta?.strictSessionLoad !== true) return "unsupported session operation: strictSessionLoad missing"
    if (!record(sessions) || !record(sessions.close)) return "unsupported session operation: session close missing"
  },
  newSessionParams(options, mcpServers) {
    return { cwd: options.cwd, mcpServers, _meta: { kiro: {
          modeId: inlineAgentId(options), customAgents: [inlineAgent(options, mcpServers)],
        } } }
  },
  loadParams(sessionId, options, mcpServers) {
    const params = this.newSessionParams(options, mcpServers)
    return { ...params, sessionId, _meta: { kiro: {
          ...(params._meta as { kiro: Record<string, unknown> }).kiro, requireExisting: true,
        } } }
  },
  checkSessionMode(session, options) {
    checkInlineSessionMode(session, inlineAgentId(options))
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
      const model = session.configOptions?.find(option => option.id === "model")
      session.models = { currentModelId: typeof model?.currentValue === "string" ? model.currentValue : "",
        availableModels: configValues(session, "model").map(option => ({
          modelId: option.value,
          name: option.name ?? option.value,
          ...(typeof option.description === "string" ? { description: option.description } : {}),
        })),
      }
    },
    catalogReady(session) {
      const values = configValues(session, "model")
      if (!values.length) return false
      if (values.length > 1) return true
      const sole = values[0]!
      return (typeof sole.description === "string" && !!sole.description.trim()) || record(sole._meta?.kiro) ||
        session.configOptions?.some(option => option.id === "effortLevel") === true
    },
    effortOptions(session) {
      const effort = session.configOptions?.find(option => option.id === "effortLevel")
      if (!effort) return
      const runtimeEfforts = [...new Set(configValues(session, "effortLevel").map(option => option.value))]
      return {
        runtimeEfforts,
        ...(runtimeEfforts.includes(effort.currentValue) ? { baselineEffort: effort.currentValue } : {})
      }
    },
    supportsEffort(session) {
      const current = session.configOptions?.find(option => option.id === "model")?.currentValue
      const supports = configValues(session, "model").find(option => option.value === current)?._meta?.kiro?.hasEffort
      return typeof supports === "boolean" ? supports : undefined
    },
    listModels(session) {
      return configValues(session, "model").map(option => {
        const meta = option._meta?.kiro
        const runtimeEfforts = meta?.hasEffort === true && Array.isArray(meta.effortLevels)
          ? [...new Set(meta.effortLevels.filter(value => typeof value === "string" && !!value))] : []
        return { modelId: option.value, name: option.name ?? option.value,
          ...(typeof option.description === "string" ? { description: option.description } : {}), runtimeEfforts,
          ...(typeof meta?.defaultEffortLevel === "string" && runtimeEfforts.includes(meta.defaultEffortLevel)
            ? { baselineEffort: meta.defaultEffortLevel }
            : {}),
        }
      })
    },
  },
  sessionEvent(method, params) {
    if (method === "_kiro/customAgent/not_found") return { kind: "failure", cause: "agent-not-found" }
    if (method === "_kiro/tools/didChange") {
      if (!Array.isArray(params.tags)) return { kind: "failure", cause: "malformed-tools" }
      const tags: Array<{ tag: string; source?: string }> = []
      for (const item of params.tags) {
        if (typeof item === "string" && item.length) { tags.push({ tag: item }); continue }
        if (!record(item) || typeof item.tag !== "string" || !item.tag)
          return { kind: "failure", cause: "malformed-tools" }
        if (item.source !== undefined && typeof item.source !== "string")
          return { kind: "failure", cause: "unknown-tool-source" }
        tags.push({ tag: item.tag, ...(typeof item.source === "string" ? { source: item.source } : {}) })
      }
      return { kind: "tools", tags }
    }
    if (method !== "session/update" && method !== "_kiro.dev/session/update") return
    const update = params.update
    if (!record(update) || typeof update.sessionUpdate !== "string")
      return { kind: "failure", cause: "malformed-update" }
    if (update.sessionUpdate === "current_mode_update") {
      return typeof update.currentModeId === "string" && update.currentModeId.length > 0
        ? { kind: "mode", modeId: update.currentModeId } : { kind: "failure", cause: "malformed-mode" }
    }
    if (update.sessionUpdate === "config_option_update") {
      const options = update.configOptions
      if (!Array.isArray(options) || options.some(option => !record(option) || typeof option.id !== "string")) {
        return { kind: "failure", cause: "malformed-config" }
      }
      if (
        options.some(
          option => ["mode", "model", "effortLevel"].includes(option.id) && typeof option.currentValue !== "string"
        )
      )
        return { kind: "failure", cause: "malformed-config" }
      const modes = options.filter(option => option.id === "mode")
      if (modes.length > 1 || (modes.length && !modes[0].currentValue)) {
        return { kind: "failure", cause: "malformed-config" }
      }
      return { kind: "config", configOptions: options as SessionConfigOption[] }
    }
  },
  isInternalToolCall(update) {
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return false
    const meta = record(update._meta) ? update._meta : undefined
    const kiro = meta && record(meta.kiro) ? meta.kiro : undefined
    if ((kiro && ("serverName" in kiro || "mcpTool" in kiro)) || (meta && "mcpToolIdentity" in meta)) return false
    const input = update.rawInput
    return record(input) && Object.keys(input).length === 1 && typeof input.id === "string" &&
      input.id.startsWith("tool::")
  },
}

export const engineDefaults: { value: "v2" | "v3" } = { value: "v3" }

/** Select an adapter before startup; unsupported values never reach process creation. */
export function selectEngine(value: unknown): KiroEngine {
  if (value === undefined) value = engineDefaults.value
  if (value === "v2") return v2Engine
  if (value === "v3") return v3Engine
  throw new TypeError("Engine must be v2 or v3")
}

const clientEngines = new WeakMap<ACPClient, KiroEngine>()

/** Bind the selected engine for this client's lifetime. */
export function bindEngine(client: ACPClient, engine: KiroEngine): void { clientEngines.set(client, engine) }

/** Read engine capabilities without exposing adapter state on the public client. */
export function engineFor(client: ACPClient): KiroEngine { return clientEngines.get(client) ?? v2Engine }

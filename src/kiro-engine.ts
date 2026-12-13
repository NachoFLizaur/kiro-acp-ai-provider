import type { ACPClient, ACPClientOptions, ACPSession, AcpStdioMcpServer, PermissionRequest } from "./acp-client"
import { createHash } from "node:crypto"
import { KiroACPError } from "./acp-errors"
import { KiroModeError } from "./acp-errors"
import type { V3SessionEvent } from "./v3-session-registry"
export { KiroModeError } from "./acp-errors"

export interface KiroEngine {
  readonly id: "v2" | "v3"
  readonly scopedTools: boolean
  checkInitialize(result: unknown): string | undefined
  newSessionParams(options: ACPClientOptions, mcpServers: AcpStdioMcpServer[]): Record<string, unknown>
  loadParams(sessionId: string, options: ACPClientOptions, mcpServers: AcpStdioMcpServer[]): Record<string, unknown>
  checkSessionMode(session: ACPSession, options: ACPClientOptions): void
  permissionServerName(request: PermissionRequest): unknown
  sessionEvent?(method: string, params: Record<string, unknown>): V3SessionEvent | undefined
}

export const v2Engine: KiroEngine = {
  id: "v2",
  scopedTools: false,
  checkInitialize(result) {
    if (!result || typeof result !== "object" || !("agentInfo" in result)) {
      return "Invalid response from initialize: missing agentInfo"
    }
  },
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

/** Build a session-local agent without workspace inheritance; a missing or blank prompt always gets a non-empty fallback. */
export function inlineAgent(options: ACPClientOptions, mcpServers: AcpStdioMcpServer[]): Record<string, unknown> {
  return {
    id: inlineAgentId(options),
    description: "Client-provided SDK agent",
    prompt: options.agentPrompt?.trim() ? options.agentPrompt : "Follow the user's instructions using only the tools supplied by the client.",
    tools: mcpServers.map(server => `@${server.name}`),
    includeMcpJson: false,
    mcpServers: {},
    permissions: { rules: ["builtin", "fs_read", "fs_write", "shell", "web_fetch", "web_search", "subagent", "skill", "power", "context"]
      .map(capability => ({ capability, effect: "deny" })) },
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export const v3Engine: KiroEngine = {
  id: "v3",
  scopedTools: true,
  checkInitialize(result) {
    // Inspect the initialize reply before probing; malformed replies or missing operations always refuse v3 startup.
    if (!record(result) || result.protocolVersion !== 1 || !record(result.agentCapabilities)) {
      return "malformed initialize reply"
    }
    const capabilities = result.agentCapabilities
    const meta = record(capabilities._meta) && record(capabilities._meta.kiro) ? capabilities._meta.kiro : undefined
    const sessions = capabilities.sessionCapabilities
    if (capabilities.loadSession !== true || meta?.strictSessionLoad !== true || !record(sessions) || !record(sessions.close)) {
      return "unsupported session operation"
    }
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
    // Compare both reply modes with the stable identity before registration or prompting; mismatches refuse without repair.
    const expected = inlineAgentId(options)
    if (session.modes?.currentModeId !== expected) throw new KiroModeError("reply-mode-mismatch")
    const modes = Array.isArray(session.configOptions) ? session.configOptions.filter(option => option?.id === "mode") : []
    if (modes.length !== 1 || modes[0]?.currentValue !== expected) throw new KiroModeError("reply-config-mismatch")
  },
  permissionServerName(request) {
    const kiro = request?._meta?.kiro as { mcpTool?: { identity?: { serverName?: unknown } } } | undefined
    return kiro?.mcpTool?.identity?.serverName
  },
  sessionEvent(method, params) {
    if (method === "_kiro/customAgent/not_found") return { kind: "failure", cause: "agent-not-found" }
    if (method !== "session/update" && method !== "_kiro.dev/session/update") return
    const update = params.update
    if (!record(update) || typeof update.sessionUpdate !== "string") return { kind: "failure", cause: "malformed-update" }
    if (update.sessionUpdate === "current_mode_update") {
      return typeof update.currentModeId === "string" && update.currentModeId.length > 0
        ? { kind: "mode", modeId: update.currentModeId } : { kind: "failure", cause: "malformed-mode" }
    }
    if (update.sessionUpdate === "config_option_update") {
      const options = update.configOptions
      if (!Array.isArray(options) || options.some(option => !record(option) || typeof option.id !== "string")) {
        return { kind: "failure", cause: "malformed-config" }
      }
      const modes = options.filter(option => option.id === "mode")
      if (!modes.length) return
      if (modes.length !== 1 || typeof modes[0].currentValue !== "string" || !modes[0].currentValue) {
        return { kind: "failure", cause: "malformed-config" }
      }
      return { kind: "mode", modeId: modes[0].currentValue }
    }
  },
}

export const engineDefaults: { value: "v2" | "v3" } = { value: "v2" }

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

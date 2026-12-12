import type { ACPClientOptions, InitializeResult, ACPSession, PermissionRequest } from "./acp-client"
import { generateToollessAgentConfig } from "./agent-config"
import { KiroACPError, KIRO_MODE_REASON } from "./acp-errors"

export interface KiroEngine {
  readonly id: "v2" | "v3"
  launchArgs(options: ACPClientOptions, agentName?: string, pinEngine?: boolean): string[]
  checkInitialize(result: unknown): string | undefined
  logDir(result: unknown): string | undefined
  agentConfig(options: { name: string; prompt?: string; model?: string }): Record<string, unknown>
  newSessionParams(cwd: string, mcpServers: unknown[], agentName?: string): Record<string, unknown>
  checkSessionMode(session: ACPSession, agentName?: string): void
  permissionServerName(request: PermissionRequest): unknown
}

export class KiroModeError extends KiroACPError {
  constructor() { super("Kiro did not activate the configured agent mode", -1, { reason: KIRO_MODE_REASON }) }
}

interface V3InitializeResult { agentCapabilities: Record<string, unknown> }

export const v2Engine: KiroEngine = {
  id: "v2",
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
  checkSessionMode() {},
  permissionServerName(request) { return request?._meta?.mcpToolIdentity?.serverName },
}

export const v3Engine: KiroEngine = {
  ...v2Engine,
  id: "v3",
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
  checkSessionMode(session, agentName) {
    if (agentName && session.modes?.currentModeId !== agentName) throw new KiroModeError()
  },
  permissionServerName(request) {
    const kiro = request?._meta?.kiro as { mcpTool?: { identity?: { serverName?: unknown } } } | undefined
    return kiro?.mcpTool?.identity?.serverName
  },
}

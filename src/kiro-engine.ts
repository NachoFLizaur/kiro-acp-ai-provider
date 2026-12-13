import type { ACPClient, ACPClientOptions, ACPSession, AcpStdioMcpServer, PermissionRequest } from "./acp-client"

export interface KiroEngine {
  readonly id: "v2" | "v3"
  readonly scopedTools: boolean
  checkInitialize(result: unknown): string | undefined
  newSessionParams(options: ACPClientOptions, mcpServers: AcpStdioMcpServer[]): Record<string, unknown>
  loadParams(sessionId: string, options: ACPClientOptions, mcpServers: AcpStdioMcpServer[]): Record<string, unknown>
  checkSessionMode(session: ACPSession, options: ACPClientOptions): void
  permissionServerName(request: PermissionRequest): unknown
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

const clientEngines = new WeakMap<ACPClient, KiroEngine>()

/** Bind the selected engine for this client's lifetime. */
export function bindEngine(client: ACPClient, engine: KiroEngine): void { clientEngines.set(client, engine) }

/** Read engine capabilities without exposing adapter state on the public client. */
export function engineFor(client: ACPClient): KiroEngine { return clientEngines.get(client) ?? v2Engine }

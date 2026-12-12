// ACP Client
export {
  ACPClient,
  KiroACPError,
  KiroACPConnectionError,
  KIRO_NOT_LOGGED_IN_REASON,
  KIRO_TOOLS_REQUIRE_AGENT_REASON,
  KIRO_MODE_REASON,
  KIRO_SESSION_RESTORE_REASON,
  KIRO_BRIDGE_REASON,
  KIRO_SESSION_CLOSED_REASON,
  KIRO_PROFILE_MIGRATION_REASON,
  isKiroNotLoggedInError,
  type ACPClientOptions,
  type ACPSession,
  type AvailableTool,
  type ContentBlock,
  type Mode,
  type Model,
  type SessionUpdate,
  type PermissionOption,
  type PermissionRequest,
  type PermissionDecision,
  type InitializeResult,
  type CommandResult,
  type EffortOptionsResult,
  type SessionMetadata,
  type SessionConfigOption,
  type PromptOptions,
} from "./acp-client"

// Language Model
export { KiroACPLanguageModel, type KiroACPModelConfig } from "./kiro-acp-model"

// Session affinity: x-session-affinity/x-session-reset header protocol helpers.
export { interceptSessionAffinity, hashPromptMessages, diverged } from "./session-affinity"

// Provider
export type { CancelTurnOptions, TurnRegistry } from "./turn-registry"
export {
  createKiroAcp,
  type KiroACPProvider,
  type KiroACPProviderSettings,
  type KiroACPModelOverrides,
} from "./kiro-acp-provider"

// Agent Config
export {
  generateAgentConfig,
  writeAgentConfig,
  type AgentConfigOptions,
} from "./agent-config"

// MCP Bridge Tools
export {
  type MCPToolDefinition,
  type MCPToolInputSchema,
  type MCPToolsFile,
} from "./mcp-bridge-tools"

// IPC Server — types only at the root. AI-SDK provider auto-discovery (e.g.
// in a host like opencode) selects the first sorted `create*` export as the
// factory; a root `createIPCServer` would sort before and shadow
// `createKiroAcp` ("I" < "K"). Keeping `createIPCServer` off the root ensures
// `createKiroAcp` is chosen — it ships on the `./ipc` subpath instead.
// Type-only exports add no runtime namespace keys, so they are safe here.
export {
  type IPCServer,
  type IPCServerOptions,
  type IPCContentBlock,
  type PendingToolCall,
  type ToolResultRequest,
  type ToolExecuteResponse,
} from "./ipc-server"

// Opaque effort values discovered from and relayed to the Kiro runtime.
export type { KiroEffort } from "./kiro-effort"

// Utilities. `verifyAuthAsync` starts with "v" — safe for the auto-discovery
// invariant above (no new `create*` root export).
export { verifyAuth, verifyAuthAsync, type AuthStatus, type VerifyAuthOptions } from "./kiro-auth"
export { stallReason } from "./kiro-log-hint"
export {
  listModels,
  type ListModelsOptions,
  type ModelWithEfforts,
} from "./kiro-models"
export { getQuota, type QuotaInfo, type GetQuotaOptions } from "./kiro-quota"

// Keep spawn replaceable on the module object in tests.
import * as childProcess from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { ACPFrameReader } from "./acp-frame-reader"
import { withConversationLocks } from "./conversation-lock"
import { createHash, randomBytes } from "node:crypto"
import { fileURLToPath } from "node:url"
import { dirname, join, isAbsolute } from "node:path"
import { existsSync, readFileSync, statSync, lstatSync, appendFileSync } from "node:fs"
import { extractBridge } from "./bridge-extraction"
import {
  CLEARED_BRIDGE_ENVIRONMENT, generateToollessAgentConfig, getMcpServerName, mcpServerEntry
} from "./agent-config"
import { createPrivateAgent, type PrivateAgent } from "./private-agent"
import { createSessionDirectory, type SessionDirectory } from "./session-directory"
import { createPrivateProcessDirectory, type PrivateProcessDirectory } from "./private-process-directory"
import {
  registerRetirementOwner,
  retireSession,
  sessionMappingKeys,
  rememberSessionMapping,
  unloadSession
} from "./v3-turn-recovery"
import { recordOwnedReplacement, replacePersistedSessions, type ClearBoundary } from "./session-storage"
import { prepareToolsDirectory } from "./tools-directory"
import type { MCPToolDefinition } from "./mcp-bridge-tools"
import { cleanupLegacyAgentConfigs } from "./legacy-agent-cleanup"
import { excludedDirectories, kiroLaunch, resolveKiroExecutable } from "./kiro-command"
import { externalAgentNames } from "./agent-inventory"
import { createIPCServer, type IPCServer, type PendingToolCall } from "./ipc-server"
import { deriveToolTimeLimits, type ToolTimeLimits } from "./tool-time-limit"
import type { LaneRouter } from "./lane-router"
import type { KiroEffort } from "./kiro-effort"
import {
  effectiveApiKey, hostDirectories, maskApiKey, rejectedKeyError, rememberApiKey, startedApiKey, withoutPartialKey
} from "./api-key"
import { keyRejected } from "./kiro-log-hint"
import { verifyStartedAuth } from "./kiro-auth"
import { embeddedBridge, hasBytes } from "./bridge-launch"
import {
  consumeLostPrompt,
  forgetLostPrompts,
  processFailed,
  preserveLostPrompts
} from "./client-failure"
import { cancelLostTurns, noteRetiredCall } from "./lost-turns"
import { removeTrackedToolsFile, toolsFilesFor, writeTrackedToolsFile } from "./client-tools"
import { observeEnvironment } from "./client-environment"
import { InstructionDeliveryLedger, type InstructionDeliveryToken } from "./delivery-ledger"
import { KiroACPError, KiroACPConnectionError } from "./acp-errors"
import { isKiroReply, type PdfTurn, type SessionMedia } from "./pdf-documents"
import { bindEngine, engineFor, selectEngine, v2Engine, KiroModeError, KiroV3CompatibilityError } from "./kiro-engine"
import {
  checkEngineCompatibility,
  kiroCliIdentity,
  warnEngineFallback,
  cacheEngineIncompatibility,
  warnIgnoredV3Trust
} from "./engine-selection"
import {
  EngineLaunchEvidence,
  KiroV2CompatibilityError,
  documentedEngineRefusal,
  isEnginePrerequisiteFailure,
  isUnauthenticatedInitialize
} from "./engine-startup"
import { V3SessionRegistry, type V3SessionEntry } from "./v3-session-registry"
import type { V3SessionCause } from "./acp-errors"
import { inlineAgentId } from "./kiro-engine"
export { KiroACPError, KiroACPConnectionError } from "./acp-errors"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ContentBlock {
  type: "text" | "image" | "resource"
  text?: string
  data?: string
  mimeType?: string
  /** The embedded document of a `resource` block. */
  resource?: { uri: string; mimeType: string; blob: string }
}

export interface Mode {
  id: string
  name: string
  description?: string
  _meta?: { welcomeMessage?: string }
}

export interface Model {
  modelId: string
  name: string
  description?: string
}

export interface ACPSession {
  sessionId: string
  modes: { currentModeId: string; availableModes: Mode[] }
  models: { currentModelId: string; availableModels: Model[] }
  configOptions?: SessionConfigOption[]
}

export interface SessionConfigOption {
  id: string
  currentValue: string
  options?: Array<{ value: string; name?: string; description?: string; _meta?: { kiro?: {
        hasEffort?: boolean; effortLevels?: string[]; defaultEffortLevel?: string; [key: string]: unknown
      }; [key: string]: unknown } }>
  [key: string]: unknown
}

export interface SessionUpdate {
  sessionUpdate: string
  [key: string]: unknown
}

/** Whether a compaction dropped the files sent so far; the one that Kiro makes as a last resort can keep some. */
function dropsMedia(update: SessionUpdate, loading: boolean): boolean {
  const kiro = (update._meta as
    { kiro?: { kind?: unknown; summarization?: { status?: unknown }; compaction?: { tier?: unknown } } } | undefined)?.kiro
  return update.sessionUpdate === "session_info_update" &&
    kiro?.kind === (loading ? "summarization_separator" : "summarization_completed") &&
    (kiro.summarization?.status ?? "success") === "success" && kiro.compaction?.tier !== "brute_force"
}

/** Return the exact user text confirmed by a steering injection update. */
export function steeringInjectedContent(update: SessionUpdate): string | undefined {
  if (update.sessionUpdate === "AgentExecutionSteeringInjected") {
    return typeof update.content === "string" ? update.content : undefined
  }
  const meta = update._meta as { kiro?: { kind?: unknown; content?: unknown } } | undefined
  if (update.sessionUpdate === "session_info_update" && meta?.kiro?.kind === "steering_injected") {
    return typeof meta.kiro.content === "string" ? meta.kiro.content : undefined
  }
  return undefined
}

export interface PermissionOption {
  optionId?: string
  /** Fallback identifier when optionId is absent. */
  id?: string
  name?: string
  label?: string
  /** ACP permission kind; unknown values are preserved. */
  kind?: string
}

export interface PermissionRequest {
  sessionId?: string
  toolCall: {
    toolCallId: string
    name?: string | null
    title?: string | null
    kind?: string | null
    status?: string | null
    rawInput?: unknown
    [key: string]: unknown
  }
  options: PermissionOption[]
  _meta?: {
    mcpToolIdentity?: { serverName?: string; toolName?: string }
    [key: string]: unknown
  }
}

export interface PermissionDecision {
  outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" }
}

export interface InitializeResult {
  /** Always present on v2; v3 may omit it. */
  agentInfo?: { name: string; version: string }
  agentCapabilities: Record<string, unknown>
}

/** Main-client engine selection; process readiness is not per-session tool authorization. */
export interface KiroEngineStatus {
  readonly engine: "v2" | "v3"
  readonly selection: "default" | "explicit"
  readonly ready: boolean
  readonly fallbackReason?: string
}

export interface CommandResult {
  success: boolean
  message: string
  data?: Record<string, unknown>
}

export interface EffortOptionsResult {
  runtimeEfforts: KiroEffort[]
  baselineEffort?: KiroEffort
}

export interface AvailableTool {
  name: string
  source: string
  description?: string
}

export interface SessionMetadata {
  sessionId: string
  contextUsagePercentage?: number
  contextWindow?: number
  meteringUsage?: Array<{ unit: string; unitPlural: string; value: number }>
  turnDurationMs?: number
}

export interface ACPClientOptions {
  cwd: string
  engine?: "v2" | "v3"
  agent?: string
  /** Adds blanket CLI trust only for agentless sessions; ignored with an agent. */
  trustAllTools?: boolean
  env?: Record<string, string>
  agentPrompt?: string
  /** Only v3 uses this hook to narrow an otherwise valid one-time approval. */
  onPermission?: (request: PermissionRequest) => PermissionDecision
  onUpdate?: (sessionId: string, update: SessionUpdate) => void
  onExtension?: (method: string, params: Record<string, unknown>) => void
  clientInfo?: { name: string; version: string; title?: string }
  /** Time limit for one tool call, in minutes (default: 45). */
  mcpTimeout?: number
  /** Internal marker for the toolless catalogue agent identity.
   * @internal */
  privateSessionCwd?: boolean
  /** Cloned clients retain this cancellation hook on either engine. */
  onToolCallCancelled?: (callId: string) => void
  /** Observe client-owned clear rebinding, independent of request-model lifetime.
   * @internal */
  onSessionReplaced?: (previous: string, replacement: string, affinities: string[]) => void
}

export interface PromptOptions {
  sessionId: string
  prompt: ContentBlock[]
  onUpdate: (update: SessionUpdate) => void
  signal?: AbortSignal
}

// ---------------------------------------------------------------------------
// JSON-RPC types (internal)
// ---------------------------------------------------------------------------

interface JsonRpcRequest {
  jsonrpc: "2.0"
  id: number
  method: string
  params?: unknown
}

interface JsonRpcNotification {
  jsonrpc: "2.0"
  method: string
  params?: unknown
}

interface JsonRpcResponse {
  jsonrpc: "2.0"
  id: number
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

interface JsonRpcServerRequest {
  jsonrpc: "2.0"
  id: number
  method: string
  params?: unknown
}

type JsonRpcMessage = JsonRpcResponse | JsonRpcNotification | JsonRpcServerRequest

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseEffortOptions(result: unknown): EffortOptionsResult | undefined {
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    return undefined
  }

  const response = result as Record<string, unknown>
  if (
    !Array.isArray(response.options) ||
    (response.hasMore !== undefined && typeof response.hasMore !== "boolean") ||
    response.hasMore === true
  ) {
    return undefined
  }

  const runtimeEfforts: KiroEffort[] = []
  const activeStates = new Map<string, boolean>()
  const activeEfforts: string[] = []
  let hasAmbiguousActiveState = false

  for (const option of response.options) {
    if (typeof option !== "object" || option === null || Array.isArray(option)) {
      return undefined
    }

    const entry = option as Record<string, unknown>
    if (
      typeof entry.value !== "string" ||
      entry.value.length === 0 ||
      (entry.label !== undefined && typeof entry.label !== "string") ||
      (entry.active !== undefined && typeof entry.active !== "boolean")
    ) {
      return undefined
    }

    const isActive = entry.active !== undefined ? entry.active === true
      : typeof entry.label === "string" && /(?:^|\s)\[active\]$/.test(entry.label.trim())
    const previousActiveState = activeStates.get(entry.value)
    if (previousActiveState !== undefined) {
      if (previousActiveState !== isActive) hasAmbiguousActiveState = true
      continue
    }

    activeStates.set(entry.value, isActive)
    runtimeEfforts.push(entry.value)
    if (isActive) activeEfforts.push(entry.value)
  }

  return {
    runtimeEfforts,
    ...(!hasAmbiguousActiveState && activeEfforts.length === 1
      ? { baselineEffort: activeEfforts[0]! }
      : {}),
  }
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * Value of `KiroACPError.data.reason` on errors that mean "kiro-cli is not
 * logged in": the initialize / session-new timeout that whoami corroborates,
 * and the whoami-corroborated `-32603` turn failure. A stable machine-readable
 * marker so consumers can match on it rather than on the message text.
 *
 * @since 3.3.0
 */
export const KIRO_NOT_LOGGED_IN_REASON = "not-logged-in" as const

/** Error reason for host tools supplied without a configured agent. */
export const KIRO_TOOLS_REQUIRE_AGENT_REASON = "tools-require-agent" as const

/** Login guidance for a confirmed logged-out response or auth probe. */
export const NOT_LOGGED_IN_MESSAGE = "Not logged in. Run 'kiro-cli login' to authenticate."

/**
 * Phrases owned by this package that identify a not-logged-in error by its
 * message alone; the fallback for consumers that receive a re-wrapped plain
 * `Error` (or just its message) where `data.reason` did not survive.
 */
const NOT_LOGGED_IN_PHRASES: readonly string[] = [
  "Authentication required. Not logged in.",
  "Not logged in. Run 'kiro-cli login'",
  "does not appear logged in",
]

/**
 * True when `value` is one of this package's not-logged-in errors: a
 * `KiroACPError` (or any object) whose `data.reason` is
 * `KIRO_NOT_LOGGED_IN_REASON`, or a string / `{ message }` carrying one of the
 * package's not-logged-in phrases. The marker is checked first; the phrase
 * check exists because hosts commonly re-wrap errors as plain `Error`, which
 * keeps the message but drops `data`. Never throws.
 *
 * @since 3.3.0
 */
export function isKiroNotLoggedInError(value: unknown): boolean {
  if (typeof value === "string") return containsNotLoggedInPhrase(value)
  if (typeof value !== "object" || value === null) return false
  const data = (value as { data?: unknown }).data
  if (
    typeof data === "object" && data !== null &&
    (data as { reason?: unknown }).reason === KIRO_NOT_LOGGED_IN_REASON
  ) {
    return true
  }
  const message = (value as { message?: unknown }).message
  return typeof message === "string" && containsNotLoggedInPhrase(message)
}

function containsNotLoggedInPhrase(message: string): boolean {
  return NOT_LOGGED_IN_PHRASES.some((phrase) => message.includes(phrase))
}

// ---------------------------------------------------------------------------
// Pending request tracker
// ---------------------------------------------------------------------------

interface PendingRequest {
  sessionId?: string
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  method: string
  timer: ReturnType<typeof setTimeout> | null
  cancelled?: boolean
}

// ---------------------------------------------------------------------------
// ACPClient
// ---------------------------------------------------------------------------

const DEFAULT_REQUEST_TIMEOUT_MS = 300_000 // 5 minutes (prompts can be long)
const INITIALIZE_TIMEOUT_MS = 30_000
// Kiro ends an engine that hangs about 10 s after its input closes; a signal at that moment would race it.
const STOP_TIMEOUT_MS = 12_000
const STOP_CLOSE_TIMEOUT_MS = 1_000
const PROCESS_CLOSE_TIMEOUT_MS = 1_000
const PRIVATE_AGENT_UPDATE_HINT = "Update kiro-cli or the SDK to a compatible build that honors KIRO_AGENT_CONFIG_DIR."

class StartCancelledError extends KiroACPConnectionError {
  constructor() { super("Client stopped during startup") }
}

/** One stdio MCP server entry in a `session/new` / `session/load` request. */
export interface AcpStdioMcpServer {
  name: string
  command: string
  args: string[]
  env: Array<{ name: string; value: string }>
}

/** Never wait for this client's process to end; the returned function ends it in the background. */
export let useOnce: (client: ACPClient) => () => void

/** Refuse every later start of this client and its clones. */
export let endForGood: (client: ACPClient) => void
export let endedForGood: (client: ACPClient) => boolean

// One listener for all of them. Only for sessions nobody resumes: a signal can leave a session locked.
const endingProcesses = new Set<ChildProcess>()
const signalEnding = () => { for (const proc of endingProcesses) proc.kill("SIGTERM") }

export class ACPClient {
  private readonly options: ACPClientOptions
  private readonly limits: ToolTimeLimits
  private process: ChildProcess | null = null
  private processClosed: Promise<void> = Promise.resolve()
  private readonly closedProcesses = new WeakSet<ChildProcess>()
  private readline: ACPFrameReader | null = null
  private readlineClosed = true
  private nextId = 0
  private readonly pending = new Map<number, PendingRequest>()
  private readonly rpcFailures = new WeakMap<
    KiroACPError,
    { method: string; process: WeakRef<childProcess.ChildProcess>; message?: string }
  >()
  private readonly requestTimeouts = new WeakSet<object>()
  private readonly metadata = new Map<string, SessionMetadata>()
  private readonly sessionUsage = new Map<string, SessionMetadata["meteringUsage"]>()
  private logDirectory?: string
  private readonly instructionDelivery = new InstructionDeliveryLedger()
  private readonly promptCallbacks = new Map<string, (update: SessionUpdate) => void>()
  private readonly promptTokens = new Map<string, symbol>()
  private running = false
  private draining = false
  private closingSessions = false
  private usedOnce = false
  // Shared with every clone.
  private family = { ended: false }
  private endedToolsFiles?: string[]
  startedToolless = false
  private stderrBuffer = ""
  private toolsFilePath: string | null = null
  private ipcServer: IPCServer | null = null
  private ipcPort: number | null = null
  private availableTools: AvailableTool[] = []
  private readonly sessionTools = new Map<string, AvailableTool[]>()
  private toolsReadyListeners = new Set<(tools: AvailableTool[], sessionId?: string) => void>()
  private steeringListeners = new Set<(sessionId: string, text: string) => void>()

  /**
   * Per-instance unique ID for tools file isolation. Without this, concurrent
   * clients sharing the same cwd would clobber each other's tool definitions.
   */
  private readonly instanceId = randomBytes(4).toString("hex")

  // A stable profile name allows safe resumption across client processes.
  private get agentName(): string {
    const sanitizedAgent = this.options.agent!.replace(/[^a-zA-Z0-9_-]/g, "_")
    return sanitizedAgent
  }

  private resolvedBridgePath?: string
  private verifyResolvedBridge?: () => boolean
  private temporaryBridgeDirectory?: string
  private temporaryBridgeCleanup?: () => void
  private bridgeVerificationStub?: string
  private agentDescription?: string

  private readonly sessionToolsFiles = toolsFilesFor(this)
  private compatibilityObserver?: (method: string, params: Record<string, unknown>) => void
  private engineCommitted = false
  private startupReady = false
  private engineSelection: "default" | "explicit"
  private fallbackReason?: string
  private v3StartupReady = false
  private readonly explicitEngine: boolean
  private readonly v3Sessions = new V3SessionRegistry()
  private retiredToolCalls?: Set<string>

  private privateAgent?: PrivateAgent
  private privateSessionDirectory?: SessionDirectory
  private privateProcessDirectory?: PrivateProcessDirectory
  private agentFailure?: KiroACPConnectionError
  private agentTeardown: Promise<void> = Promise.resolve()
  private lifetime = new AbortController()
  private starting?: { signal: AbortSignal; result: Promise<InitializeResult> }
  private kiroVersion = "unknown"
  private embeddedContext = false
  private deletesSessions = false
  private readonly sessionMedia = new Map<string, SessionMedia>()
  private readonly promptReports = new Map<string, Array<SessionMetadata["meteringUsage"]>>()
  /** The turn whose cancelled v2 prompt has not been reported yet, by session, for every model object.
   * @internal */
  readonly unreportedTurns = new Map<string, PdfTurn>()

  private sessionMcpEntries = new Map<string, AcpStdioMcpServer[]>()
  private readonly sessionBridgePaths = new Map<string, string>()
  private readonly toolsSnapshots = new Map<string, MCPToolDefinition[]>()
  private readonly historyTools = new Map<string, MCPToolDefinition[]>()
  private readonly sessionReplacements = new Map<string, string>()
  private readonly clearedPrefixes = new Map<string, ClearBoundary | null>()
  private readonly clearingSessions = new Set<string>()
  private readonly compactingSessions = new Set<string>()
  private readonly queuedClears = new Set<string>()
  // Sessions whose effort comes from the SDK, not the host; they outlive the process, as the sessions do.
  private readonly requestEfforts = new Set<string>()

  private mcpEntriesForToolsFile(toolsFilePath: string): AcpStdioMcpServer[] {
    if (!this.options.agent) return []
    const entry = mcpServerEntry({
      mcpBridgePath: this.resolveBridgePath(),
      toolsFilePath,
      cwd: this.options.cwd,
      timeoutMs: this.limits.bridgeMs,
    })
    entry.args.splice(3, 0, "--cwd", this.options.cwd)
    if (this.bridgeVerificationStub)
      entry.args.unshift("--input-type=module", "-e", this.bridgeVerificationStub, "--", "-")
    const env = Object.entries({ ...CLEARED_BRIDGE_ENVIRONMENT, ...hostDirectories(this, this.options.env) })
      .map(([name, value]) => ({ name, value }))
    return [{ name: getMcpServerName(this.agentName, toolsFilePath), command: entry.command, args: entry.args, env }]
  }

  private sessionCreationLock: Promise<void> = Promise.resolve()

  /**
   * Mutex for serializing the start/stop/restart decision in the model's
   * ensureClient(). Because the ACPClient is a per-provider singleton shared
   * by multiple model instances (each with its own per-model initPromise),
   * a client-level lock is required to prevent a tooled call from returning
   * early against a still-starting toolless client.
   */
  private ensureClientLock: Promise<void> = Promise.resolve()

  static {
    useOnce = client => {
      client.usedOnce = true
      return () => client.endUnattended()
    }
    endForGood = client => { client.family.ended = true }
    endedForGood = client => client.family?.ended === true
  }

  constructor(options: ACPClientOptions) {
    this.options = options
    this.explicitEngine = options.engine !== undefined
    this.engineSelection = this.explicitEngine ? "explicit" : "default"
    bindEngine(this, selectEngine(options.engine))
    observeEnvironment(this, () => this.options.env)
    this.limits = deriveToolTimeLimits(options.mcpTimeout)
    registerRetirementOwner(this, {
      cwd: options.cwd, registry: this.v3Sessions,
      // The next provider goes on with the saved sessions of one that was shut down.
      enabled: () => engineFor(this).scopedTools && !this.family.ended,
      ipc: () => this.ipcServer,
      bridgePath: id => this.sessionBridgePaths.get(id),
      hasPrompt: id => this.promptTokens.has(id),
      running: () => this.running, deletes: () => this.deletesSessions,
      request: (method, params) => this.sendRequest(method, params, 5000),
      notify: (method, params) => this.sendNotification(method, params),
      reject: (id, error) => this.rejectSessionRequests(id, error),
      forget: id => this.forgetSession(id), removeTools: path => this.removeSessionToolsFile(path),
    })
  }

  get toolTimeLimits(): Readonly<ToolTimeLimits> {
    return this.limits
  }

  /** Main-client readiness does not authorize any session's tools. */
  getEngineStatus(): KiroEngineStatus {
    return { engine: engineFor(this).id, selection: this.engineSelection, ready: this.running && this.startupReady,
      ...(this.fallbackReason === undefined ? {} : { fallbackReason: this.fallbackReason }),
    }
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  async start(toolsFilePath?: string): Promise<InitializeResult> {
    this.assertNotEnded()
    const signal = this.lifetime.signal, current = this.starting
    if (current?.signal === signal) return current.result
    if (this.running) throw new KiroACPConnectionError("Client is already running")
    const attempt = this.starting = { signal, result: (async () => {
      await current?.result.catch(() => {})
      return this.startEngine(toolsFilePath, signal)
    })() }
    try { return await attempt.result }
    finally { if (this.starting === attempt) this.starting = undefined }
  }

  private assertNotEnded(): void {
    if (this.family.ended) throw new KiroACPConnectionError("The provider was shut down")
  }

  private assertNotStopped(signal: AbortSignal): void {
    if (signal.aborted) throw new StartCancelledError()
  }

  private async startEngine(toolsFilePath: string | undefined, signal: AbortSignal): Promise<InitializeResult> {
    this.assertNotStopped(signal)
    this.startupReady = false
    await this.agentTeardown
    if (this.process && !await this.terminateProcess(this.process, false)) {
      throw new KiroACPConnectionError(
        "Previous kiro-cli did not close after SIGKILL; refusing to start another process"
      )
    }
    const reader = this.draining && !this.readlineClosed ? this.readline : undefined
    if (reader) {
      const timer = setTimeout(() => reader.close(), PROCESS_CLOSE_TIMEOUT_MS)
      await new Promise<void>(resolve => { reader.once("close", () => resolve()) })
      clearTimeout(timer)
    }
    this.assertNotStopped(signal)
    this.agentFailure = undefined
    await this.ipcServer?.stop()
    this.assertNotStopped(signal)
    if (engineFor(this).scopedTools) {
      const identity = kiroCliIdentity(this.options)
      this.v3StartupReady = false
      if (this.process || this.ipcServer) await this.preserveStartupTools(toolsFilePath, () => this.releaseResources())
      try {
        let initialized: InitializeResult | undefined
        await this.checkSharedCompatibility(identity, signal, async () => {
          initialized = await this.startV3Process(toolsFilePath, signal)
          this.assertNotStopped(signal)
          await this.checkV3Compatibility(signal)
        })
        this.assertNotStopped(signal)
        initialized ??= await this.startV3Process(toolsFilePath, signal)
        this.assertNotStopped(signal)
        if (!this.running) throw new KiroACPConnectionError("Process exited during startup")
        this.engineCommitted = true
        this.v3StartupReady = true
        this.startupReady = true
        if (this.options.trustAllTools) warnIgnoredV3Trust()
        return initialized
      } catch (error) {
        this.assertNotStopped(signal)
        if (error instanceof KiroV3CompatibilityError) cacheEngineIncompatibility(identity, error.compatibilityCause)
        // Check before cleanup so explicit or committed clients cannot downgrade.
        const fallback = error instanceof KiroV3CompatibilityError && !this.explicitEngine && !this.engineCommitted
          ? error.compatibilityCause : undefined
        const cleanup = () =>
          this.preserveStartupTools(fallback === undefined ? undefined : toolsFilePath, () => this.shutdown())
        if (fallback !== undefined) await preserveLostPrompts(this, cleanup)
        else await cleanup()
        if (fallback !== undefined) {
          await this.agentTeardown
          this.assertNotStopped(signal)
          const selected = engineFor(this)
          bindEngine(this, v2Engine)
          try {
            const initialized = await this.startEngine(toolsFilePath, signal)
            this.fallbackReason = fallback
            warnEngineFallback(fallback)
            return initialized
          } catch (fallbackError) {
            await this.shutdown()
            bindEngine(this, selected)
            if (fallbackError instanceof KiroV2CompatibilityError)
              throw new KiroACPError(
                `No supported Kiro engine: v3: ${fallback}; v2: ${fallbackError.compatibilityCause}`,
                -1,
                { reason: "engines-unavailable", v3Cause: fallback, v2Cause: fallbackError.compatibilityCause })
            throw fallbackError
          }
        }
        throw error
      }
    }
    const evidence = new EngineLaunchEvidence()
    try {
      const initialized = await this.startProcess(toolsFilePath, true, signal, evidence)
      this.assertNotStopped(signal)
      this.engineCommitted = true
      this.startupReady = true
      return initialized
    } catch (error) {
      this.assertNotStopped(signal)
      const refusal =
        this.isStartupRPCFailure(error, "initialize") &&
          !evidence.initialized &&
          !evidence.failedToSpawn &&
          !evidence.prerequisiteFailure()
          ? documentedEngineRefusal("v2", this.rpcFailures.get(error)?.message) : undefined
      if (refusal) { await this.shutdown(); throw new KiroV2CompatibilityError(refusal) }
      if (!(error instanceof KiroACPConnectionError)) {
        await preserveLostPrompts(this, () => this.shutdown())
        throw error
      }
      await this.waitForLaunchClose(evidence)
      this.assertNotStopped(signal)
      const unavailable = evidence.unavailable("v2")
      if (unavailable) { await this.shutdown(); throw new KiroV2CompatibilityError(unavailable) }
      const rejection = evidence?.rejection("v2")
      if (rejection === "v2 value rejected") {
        await this.shutdown()
        throw new KiroV2CompatibilityError("v2 engine value rejected")
      }
      if (rejection !== "engine flag rejected") {
        await preserveLostPrompts(this, () => this.shutdown())
        throw error
      }
      this.readline?.close()
      this.readline = null
      this.process = null
      await this.stopIPCServer()
      this.assertNotStopped(signal)
      try {
        const initialized = await this.startProcess(toolsFilePath, false, signal)
        this.assertNotStopped(signal)
        this.engineCommitted = true
        this.startupReady = true
        return initialized
      } catch (retryError) {
        this.assertNotStopped(signal)
        await preserveLostPrompts(this, () => this.shutdown())
        throw retryError
      }
    }
  }

  // A client waiting for another client's check leaves at once when it is stopped.
  private async checkSharedCompatibility(
    identity: string | undefined,
    signal: AbortSignal,
    check: () => Promise<void>
  ): Promise<void> {
    this.assertNotStopped(signal)
    let checking = false, onStop = () => {}
    const stopped = new Promise<never>((_, reject) => {
      onStop = () => { if (!checking) reject(new StartCancelledError()) }
      signal.addEventListener("abort", onStop)
    })
    try {
      await Promise.race([stopped, checkEngineCompatibility(identity, async () => {
        this.assertNotStopped(signal)
        checking = true
        try { await check() }
        catch (error) { this.assertNotStopped(signal); throw error }
      })])
    } finally { signal.removeEventListener("abort", onStop) }
  }

  private async startV3Process(toolsFilePath: string | undefined, signal: AbortSignal): Promise<InitializeResult> {
    const evidence = new EngineLaunchEvidence()
    try { return await this.startProcess(toolsFilePath, true, signal, evidence) }
    catch (error) {
      if (
        isKiroNotLoggedInError(error) ||
        isEnginePrerequisiteFailure(error instanceof Error ? error.message : undefined) ||
        evidence.prerequisiteFailure()
      )
        throw error
      const refusal =
        this.isStartupRPCFailure(error, "initialize") && !evidence.initialized && !evidence.failedToSpawn
          ? documentedEngineRefusal("v3", this.rpcFailures.get(error)?.message)
          : undefined
      if (refusal) throw new KiroV3CompatibilityError(refusal)
      if (this.isStartupRPCFailure(error, "initialize") && !evidence.initialized && !evidence.failedToSpawn &&
        (error.code === -32601 || error.code === -32602)
      )
        throw new KiroV3CompatibilityError(
          `unsupported session operation: ${error.code === -32601 ? "initialize missing" : "initialize parameters rejected"}`
        )
      if (error instanceof KiroACPConnectionError) {
        await this.waitForLaunchClose(evidence)
        const unavailable = evidence.unavailable("v3")
        if (unavailable) throw new KiroV3CompatibilityError(unavailable)
        const rejection = evidence?.rejection("v3")
        if (rejection) throw new KiroV3CompatibilityError(`launch flags rejected: ${rejection}`)
      }
      throw error
    }
  }

  private async waitForLaunchClose(evidence: EngineLaunchEvidence | undefined): Promise<void> {
    // Only captured launch evidence, not error wording, can authorize fallback after this wait.
    if (!evidence || evidence.failedToSpawn || evidence.initialized) return
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, PROCESS_CLOSE_TIMEOUT_MS)
      void this.processClosed.then(() => { clearTimeout(timer); resolve() })
    })
  }

  // Detach ownership before teardown so the incoming file survives for the next request.
  // Without an incoming path, teardown is unchanged.
  private async preserveStartupTools(path: string | undefined, teardown: () => Promise<void>): Promise<void> {
    const sessionFile = path ? this.sessionToolsFiles.delete(path) : false
    const clientFile = path !== undefined && this.toolsFilePath === path
    if (clientFile) this.toolsFilePath = null
    try { await teardown() }
    finally {
      if (sessionFile) this.sessionToolsFiles.add(path!)
      if (clientFile) this.toolsFilePath = path!
    }
  }

  private async openIPCServer(server: IPCServer, signal: AbortSignal): Promise<number> {
    let onStop = () => {}
    const stopped = new Promise<never>((_, reject) => {
      onStop = () => reject(new StartCancelledError())
      signal.addEventListener("abort", onStop)
    })
    try {
      const port = await Promise.race([server.start(), stopped])
      this.assertNotStopped(signal)
      return port
    } catch (error) { await server.stop(); throw error }
    finally { signal.removeEventListener("abort", onStop) }
  }

  private async startProcess(
    toolsFilePath: string | undefined,
    pinEngine: boolean,
    signal: AbortSignal,
    evidence = new EngineLaunchEvidence()
  ): Promise<InitializeResult> {
    this.stderrBuffer = ""
    this.kiroVersion = "unknown"
    this.embeddedContext = this.deletesSessions = false
    this.sessionMedia.clear()

    // Validate cwd is an absolute path to an existing directory
    const cwd = this.options.cwd
    if (!isAbsolute(cwd)) {
      throw new KiroACPError(`cwd must be absolute: ${cwd}`, -1)
    }
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
      throw new KiroACPError(`cwd is not a directory: ${cwd}`, -1)
    }

    // IPC server must start BEFORE setupAgentConfig so we have the port
    if (engineFor(this).scopedTools) this.retiredToolCalls ??= new Set<string>()
    const server: IPCServer = createIPCServer({ callMs: this.limits.callMs,
      onToolCallCancelled: (callId: string) => {
        if (engineFor(this).scopedTools) noteRetiredCall(this, callId, id => this.sessionUsable(id, "prompt"))
        this.options.onToolCallCancelled?.(callId)
      },
      ...(engineFor(this).scopedTools ? {
        laneOwner: (sessionId: string) => {
          const entry = this.v3Sessions.get(sessionId), laneId = this.sessionBridgePaths.get(sessionId)
          return this.ipcServer === server &&
            this.sessionUsable(sessionId, "tool") &&
            entry?.serverName &&
            laneId &&
            entry.bridgeGeneration !== undefined
            ? { serverName: entry.serverName, laneId, generation: entry.bridgeGeneration } : undefined
        },
        canDeliverResult: (call: Pick<PendingToolCall, "callId" | "laneId" | "laneGeneration">) =>
          this.ipcServer === server && this.bridgeCallUsable(call),
        retiredCallIds: this.retiredToolCalls,
      } : {}),
    })
    const port = await this.openIPCServer(server, signal)
    this.ipcServer = server
    this.ipcPort = port
    if (engineFor(this).scopedTools) server.onLaneDisconnect?.((path, generation) => {
      if (this.ipcServer !== server) return
      for (const [sessionId, owned] of this.sessionBridgePaths) {
        if (owned !== path) continue
        // Check generation before invalidation so only proven stale closes are ignored.
        const current =
          this.v3Sessions.get(sessionId)?.bridgeGeneration ?? server.getLaneRouter().getLaneGeneration(path)
        if (generation !== undefined && current !== undefined && generation !== current) continue
        this.invalidateSession(sessionId, "bridge-disconnected")
      }
    })

    if (this.options.agent && !engineFor(this).scopedTools) {
      void cleanupLegacyAgentConfigs(cwd)
      try { this.setupAgentConfig(toolsFilePath) } catch (error) {
        await this.shutdown()
        throw new KiroACPConnectionError(`Private agent profile verification failed: ${(error as Error).message}`)
      }
    }
    if (engineFor(this).scopedTools) this.privateSessionDirectory ??= createSessionDirectory(cwd)

    let args: string[]
    if (engineFor(this).scopedTools) {
      args = ["acp", "--agent-engine", "v3", "--workspace-trust", "untrusted"]
    } else {
      args = ["acp", ...(pinEngine ? ["--agent-engine", "v2"] : [])]
      if (this.options.agent) {
        args.push("--agent", this.agentName)
      }
      if (this.options.trustAllTools && !this.options.agent) args.push("--trust-all-tools")
    }

    // A crash/error restart calls start() without releaseResources(). Proof
    // must therefore change generation on every spawn, not just on stop().
    this.instructionDelivery.advanceGeneration()
    const env = { ...process.env, ...this.options.env }
    rememberApiKey(this, effectiveApiKey(this.options.env))
    if (this.privateAgent) env.KIRO_AGENT_CONFIG_DIR = this.privateAgent.agentsDirectory
    if (this.privateAgent || engineFor(this).scopedTools) {
      // These CLI test overrides bypass normal agent/settings discovery. Strip
      // both inherited and option values before spawn; agentless v2 is unchanged.
      for (const key of Object.keys(env)) if (/^KIRO_TEST_(?:AGENTS_DIR|SETTINGS_PATH)$/i.test(key)) delete env[key]
    }
    let launch: ReturnType<typeof kiroLaunch>
    try {
      launch = kiroLaunch(resolveKiroExecutable(env, excludedDirectories(this.options.cwd)), env as Record<string, string>)
    } catch (error) {
      await this.shutdown()
      throw new KiroACPConnectionError((error as Error).message)
    }
    const { command, ...launchOptions } = launch
    if (engineFor(this).scopedTools) this.privateProcessDirectory = createPrivateProcessDirectory(this.options.cwd)
    const processDirectory = this.privateProcessDirectory
    let proc: ChildProcess
    try {
      proc = this.process = childProcess.spawn(command, args, {
        cwd: processDirectory?.directory ?? this.privateAgent?.directory ?? this.options.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        ...launchOptions,
      })
    } catch (error) { await this.shutdown(); throw error }
    // An unhandled stream error would end the host. `exit` settles the requests, so wait for it first.
    let pipeTimer: ReturnType<typeof setTimeout> | undefined
    const pipeFailed = (error: Error) => {
      if (this.process !== proc || !this.running) return
      pipeTimer ??= setTimeout(() => {
        if (this.process === proc && this.running)
          this.failInputTransport(new KiroACPConnectionError(`Lost the connection to kiro-cli: ${error.message}`))
      }, PROCESS_CLOSE_TIMEOUT_MS)
    }
    proc.stdin?.on("error", pipeFailed)
    proc.stdout?.on("error", pipeFailed)
    proc.stderr?.on("error", () => {})
    this.processClosed = new Promise(resolve => { proc.once("close", () => {
        this.closedProcesses.add(proc)
        evidence.close()
        processDirectory?.cleanup()
        if (this.privateProcessDirectory === processDirectory) this.privateProcessDirectory = undefined
        resolve()
      }) })

    this.running = true
    this.draining = false
    this.closingSessions = false
    this.endedToolsFiles = undefined

    proc.stderr?.on("data", (chunk: Buffer) => {
      evidence.stderr(chunk)
      if (this.process !== proc) return
      // Mask before the cut, which could leave a part of the key.
      this.stderrBuffer = maskApiKey(this.stderrBuffer + chunk.toString(), startedApiKey(this))
      if (this.stderrBuffer.length > 4096) {
        this.stderrBuffer = this.stderrBuffer.slice(-4096)
      }
    })

    // Must wait for readline to finish processing buffered lines before
    // rejecting pending requests — the process can write a valid response
    // to stdout and then exit.
    proc.on("exit", (code, signal) => {
      clearTimeout(pipeTimer)
      evidence.exit(code, signal)
      if (this.process !== proc) return
      this.endedToolsFiles ??= this.currentToolsFiles()
      const unexpected = this.running
      const cancelled = this.rejectCancelledPrompts()
      if (unexpected) processFailed(this, true, cancelled)
      this.draining = unexpected
      this.running = false
      if (unexpected || engineFor(this).scopedTools)
        for (const sessionId of new Set([...this.sessionBridgePaths.keys(), ...this.sessionMcpEntries.keys()]))
          this.cancelSessionCalls(sessionId)

      const rejectPending = () => {
        if (this.process !== proc) return
        if (unexpected) processFailed(this, true, this.pendingPrompts())
        for (const [id, pending] of this.pending) {
          const detail = (pending.method === "initialize" || pending.method === "session/new")
            ? this.formatRecentStderr()
            : ""
          pending.reject(
            new KiroACPConnectionError(
              `Process exited (code=${code}, signal=${signal}) while waiting for ${pending.method}${detail}`,
            ),
          )
          clearTimeout(pending.timer ?? undefined)
          this.pending.delete(id)
        }
      }

      if (!readerClosed) {
        reader.once("close", rejectPending)
        // A child of kiro-cli can keep these pipes open. Stop when nothing more arrives, at most ten rounds later.
        let rounds = 10
        const wait = () => setTimeout(() => setImmediate(() => {
          if (reader.busy() && --rounds) timer = wait()
          else { proc.stdout?.destroy(); proc.stderr?.destroy() }
        }), PROCESS_CLOSE_TIMEOUT_MS)
        reader.busy()
        let timer = wait()
        proc.once("close", () => clearTimeout(timer))
      } else {
        rejectPending()
        // What is left open here is the error output, which a child of kiro-cli can keep.
        const timer = setTimeout(() => { proc.stdout?.destroy(); proc.stderr?.destroy() }, PROCESS_CLOSE_TIMEOUT_MS)
        proc.once("close", () => clearTimeout(timer))
      }
    })

    proc.on("error", (err) => {
      evidence.failedToSpawn = true
      processDirectory?.cleanup()
      if (this.privateProcessDirectory === processDirectory) this.privateProcessDirectory = undefined
      if (this.process !== proc) return
      processFailed(this, true, this.pendingPrompts())
      this.running = false
      for (const sessionId of new Set([...this.sessionBridgePaths.keys(), ...this.sessionMcpEntries.keys()]))
        this.cancelSessionCalls(sessionId)
      for (const [id, pending] of this.pending) {
        const detail = (pending.method === "initialize" || pending.method === "session/new")
          ? this.formatRecentStderr()
          : ""
        pending.reject(new KiroACPConnectionError(`Process error: ${err.message}${detail}`))
        clearTimeout(pending.timer ?? undefined)
        this.pending.delete(id)
      }
    })

    const reader = this.readline = new ACPFrameReader(
      proc.stdout!,
      line => {
        if (this.process === proc) this.handleLine(line)
      },
      error => {
        if (this.process === proc) this.failInputTransport(error)
      },
      undefined,
      64
    )
    let readerClosed = false
    this.readlineClosed = false
    reader.once("close", () => { readerClosed = true; if (this.process === proc) this.readlineClosed = true })

    const clientInfo = this.options.clientInfo ?? {
      name: "kiro-acp-ai-provider",
      version: "1.0.0",
      title: "Kiro ACP AI Provider",
    }

    const result = await this.sendRequest(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo,
      },
      INITIALIZE_TIMEOUT_MS,
    )

    const initResult = result as InitializeResult
    evidence.initialized = true
    this.assertNotStopped(signal)
    if (isUnauthenticatedInitialize(result)) {
      await this.shutdown()
      throw new KiroACPError(NOT_LOGGED_IN_MESSAGE, -1, { reason: KIRO_NOT_LOGGED_IN_REASON })
    }
    if (evidence.prerequisiteFailure()) {
      const error = new KiroACPConnectionError(`Kiro startup prerequisite failed${this.formatRecentStderr()}`)
      await this.shutdown()
      throw error
    }
    const initializeError = engineFor(this).checkInitialize(result)
    if (initializeError) {
      if (engineFor(this).scopedTools) throw new KiroV3CompatibilityError(initializeError)
      throw new KiroV2CompatibilityError(initializeError)
    }
    this.logDirectory = engineFor(this).logDir(result)
    if (typeof initResult.agentInfo?.version === "string") this.kiroVersion = initResult.agentInfo.version
    const prompts = initResult.agentCapabilities?.promptCapabilities
    this.embeddedContext = isRecord(prompts) && prompts.embeddedContext === true
    const sessions = initResult.agentCapabilities?.sessionCapabilities
    this.deletesSessions = isRecord(sessions) && isRecord(sessions.delete)
    try { this.privateAgent?.verify() } catch (error) {
      throw this.failAgent(`Private agent profile changed during initialize: ${(error as Error).message}`)
    }
    if (!this.running || this.process !== proc) throw new KiroACPConnectionError("Process exited during initialize")
    processFailed(this, false)
    return initResult
  }

  private async checkV3Compatibility(signal = this.lifetime.signal): Promise<void> {
    // Check scoped evidence before exposure so incomplete or foreign probes refuse startup.
    const options = { ...this.sessionOptions(), agent: undefined, agentPrompt: undefined }
    let sessionId: string | undefined
    const observations: Array<{ sessionId: string; cause?: string }> = []
    let observationBytes = 0
    let overflow = false
    let primaryFailure: unknown
    let changed = () => {}
    const onStop = () => changed()
    signal.addEventListener("abort", onStop)
    this.compatibilityObserver = (method, params) => {
      if (typeof params.sessionId !== "string") return
      if (method !== "_kiro/customAgent/not_found" && method !== "_kiro/tools/didChange") return
      const tags = params.tags
      const valid = method === "_kiro/tools/didChange" && Array.isArray(tags) && tags.every(tag => {
        if (typeof tag !== "object" || tag === null || Array.isArray(tag)) return false
        const entry = tag as { tag?: unknown; source?: unknown }
        return entry.source === "builtin" && (entry.tag === "load_resource" || entry.tag === "tool_call")
      })
      const cause = method === "_kiro/customAgent/not_found" ? "inline agent ignored: custom agent not found" :
        !Array.isArray(tags)
          ? "inline agent ignored: malformed probe tools"
          : !valid
            ? "inline agent ignored: unexpected probe tools"
            : undefined
      const bytes = Buffer.byteLength(params.sessionId) + (cause?.length ?? 0)
      if (observations.length < 64 && observationBytes + bytes <= 65536) {
        observationBytes += bytes
        observations.push({ sessionId: params.sessionId, cause })
      }
      else overflow = true
      changed()
    }
    try {
      const result = await this.sendRequest(
        "session/new",
        engineFor(this).newSessionParams(options, []),
        INITIALIZE_TIMEOUT_MS
      )
      const session = result as ACPSession | null
      if (!session || typeof session.sessionId !== "string" || !session.sessionId) {
        throw new KiroV3CompatibilityError("malformed probe reply")
      }
      sessionId = session.sessionId
      if (!session.modes || typeof session.modes.currentModeId !== "string" || !Array.isArray(session.configOptions) ||
        !session.configOptions.some(option => option?.id === "mode" && typeof option.currentValue === "string")) {
        throw new KiroV3CompatibilityError("malformed probe reply")
      }
      const refused = observations.find(observation => observation.sessionId === sessionId && observation.cause)
      if (refused?.cause) throw new KiroV3CompatibilityError(refused.cause)
      if (session.modes.currentModeId !== inlineAgentId(options))
        throw new KiroV3CompatibilityError(
          `inline agent ignored: ${session.modes.currentModeId === "vibe" ? "vibe mode" : "foreign mode"}`
        )
      try { engineFor(this).checkSessionMode(session, options) }
      catch { throw new KiroV3CompatibilityError("inline agent ignored: config mode mismatch") }
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new KiroACPError("Request timed out after 5000ms: startup tools observation", -1)),
          5000
        )
        changed = () => {
          if (signal.aborted) { clearTimeout(timer); reject(new StartCancelledError()); return }
          const own = observations.filter(observation => observation.sessionId === sessionId)
          if (overflow || own.some(observation => observation.cause)) {
            clearTimeout(timer)
            reject(
              overflow
                ? new KiroACPError("Startup probe notification limit exceeded", -1)
                : new KiroV3CompatibilityError(own.find(observation => observation.cause)!.cause!)
            )
          } else if (own.length) {
            clearTimeout(timer)
            resolve()
          }
        }
        changed()
      })
    } catch (error) {
      const refusal =
        this.isStartupRPCFailure(error, "session/new") &&
          !isKiroNotLoggedInError(error) &&
          !isEnginePrerequisiteFailure(error.message)
          ? documentedEngineRefusal("v3", this.rpcFailures.get(error)?.message) : undefined
      primaryFailure = refusal
        ? new KiroV3CompatibilityError(refusal)
        : this.isStartupRPCFailure(error, "session/new") &&
          !isKiroNotLoggedInError(error) &&
          !isEnginePrerequisiteFailure(error.message) &&
          (error.code === -32601 || error.code === -32602)
          ? new KiroV3CompatibilityError(
            `unsupported session operation: ${error.code === -32601 ? "session/new missing" : "inline agent parameters rejected"}`
          )
          : error
      throw primaryFailure
    } finally {
      signal.removeEventListener("abort", onStop)
      this.compatibilityObserver = undefined
      if (sessionId) {
        try { await retireSession(this, sessionId, { probe: true }) }
        catch (error) {
          if (primaryFailure) throw primaryFailure
          if (this.isStartupRPCFailure(error, "session/close") && (error.code === -32601 || error.code === -32602)) {
            throw new KiroV3CompatibilityError("probe cleanup failed: session close rejected")
          }
          // A busy Kiro can close slowly, which says nothing about the check that just passed.
          if (!this.requestTimeouts.has(error as object) || signal.aborted || !this.process?.stdin?.writable) throw error
        }
      }
    }
  }

  /** Serialize teardown, retaining ownership and refusing replacement until the child closes. */
  async stop(): Promise<void> {
    this.lifetime.abort()
    this.lifetime = new AbortController()
    await this.shutdown()
  }

  // Internal teardown must not cancel the start attempt that requested it.
  private async shutdown(): Promise<void> {
    const previous = this.agentTeardown
    const graceful = this.running
    this.running = false
    this.draining = false
    this.rejectCancelledPrompts()
    const toolsFiles = this.currentToolsFiles()
    const teardown = this.agentTeardown = (async () => {
      await previous
      const proc = this.process
      if (proc && graceful && engineFor(this).scopedTools) await this.closeOpenSessions(proc)
      if (proc && !await this.terminateProcess(proc, graceful)) {
        this.rejectStoppedRequests()
        await this.stopIPCServer()
        return
      }
      await this.releaseResources(toolsFiles)
    })()
    if (this.usedOnce) teardown.catch(() => {})
    else await teardown
  }

  // Nothing here may keep the host alive; if it exits first, the process gets a signal.
  private endUnattended(): void {
    const proc = this.process
    if (proc && !this.closedProcesses.has(proc)) {
      if (!endingProcesses.size) process.on("exit", signalEnding)
      endingProcesses.add(proc)
      proc.once("close", () => {
        endingProcesses.delete(proc)
        if (!endingProcesses.size) process.off("exit", signalEnding)
      })
      proc.unref?.()
      for (const pipe of [proc.stdin, proc.stdout, proc.stderr]) (pipe as { unref?(): void } | null)?.unref?.()
    }
    void this.stopIPCServer()
    void this.stop().catch(() => {})
  }

  // An open session can stay locked after kiro-cli ends, so close it but keep its saved mapping.
  private async closeOpenSessions(proc: ChildProcess): Promise<void> {
    const open = [...new Set([...this.sessionBridgePaths.keys(), ...this.sessionMcpEntries.keys()])].filter(id =>
      ["registering", "loading", "ready"].includes(this.v3Sessions.get(id)?.status.kind ?? ""))
    const input = proc.stdin
    if (!open.length || !input?.writable || this.closedProcesses.has(proc)) return
    if (proc.exitCode != null || proc.signalCode != null) return
    this.closingSessions = true
    const ids: number[] = []
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); proc.off("exit", done); proc.off("close", done); resolve() }
      const timer = setTimeout(done, STOP_CLOSE_TIMEOUT_MS)
      if (this.usedOnce) timer.unref()
      proc.once("exit", done)
      proc.once("close", done)
      input.on("error", done)
      const send = (frame: object) => { input.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n") }
      let waiting = open.length
      const answered = () => { if (--waiting === 0) done() }
      for (const sessionId of open) {
        const id = this.nextId++
        ids.push(id)
        this.pending.set(id, { resolve: answered, reject: answered, method: "session/close", timer: null, sessionId })
        if (this.promptTokens.has(sessionId)) send({ method: "session/cancel", params: { sessionId } })
        send({ id, method: "session/close", params: { sessionId } })
      }
    })
    for (const id of ids) this.pending.delete(id)
  }

  private async stopIPCServer(): Promise<void> {
    const server = this.ipcServer
    this.ipcServer = null
    this.ipcPort = null
    try { await server?.stop() } catch { /* nothing else depends on it */ }
  }

  // The next message waits for a cancelled prompt, and an ending process no longer has to answer it.
  private rejectCancelledPrompts(): string[] {
    const sessions: string[] = []
    for (const [id, pending] of this.pending) {
      if (!pending.cancelled) continue
      this.pending.delete(id)
      clearTimeout(pending.timer ?? undefined)
      sessions.push(pending.sessionId!)
      pending.reject(new KiroACPConnectionError("Client is not running"))
    }
    return sessions
  }

  private rejectStoppedRequests(): void {
    for (const [, pending] of this.pending) {
      try {
        clearTimeout(pending.timer ?? undefined)
        pending.reject(new KiroACPConnectionError("Client stopped"))
      } catch {
        // A rejection handler that throws must not block the rest of teardown
      }
    }
    this.pending.clear()
  }

  // Wait for close rather than exit so unread pipes cannot outlive their owned resources.
  private async terminateProcess(proc: ChildProcess, graceful: boolean): Promise<boolean> {
    if (this.closedProcesses.has(proc)) return true
    const wait = (ms: number) => new Promise<boolean>(resolve => {
      const done = () => { clearTimeout(timer); resolve(true) }
      const timer = setTimeout(() => { proc.removeListener("close", done); resolve(false) }, ms)
      if (this.usedOnce) timer.unref()
      proc.once("close", done)
    })
    if (graceful) {
      const closed = wait(STOP_TIMEOUT_MS)
      proc.stdin?.end()
      if (await closed) return true
    }
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      const closed = wait(PROCESS_CLOSE_TIMEOUT_MS)
      try { proc.kill(signal) } catch { /* still wait for close */ }
      if (await closed) return true
    }
    return false
  }

  // Taken when a process ends or is stopped: a file written later belongs to a request for the next one.
  private currentToolsFiles(): string[] {
    if (this.toolsFilePath) this.sessionToolsFiles.add(this.toolsFilePath)
    return [...this.sessionToolsFiles]
  }

  /**
   * Release every resource this client may hold, regardless of whether the
   * child process is (or ever was) running. Safe to call repeatedly: every
   * step checks for and clears its own state, and every step is guarded so a
   * failure in one cannot prevent the others from running.
   */
  private async releaseResources(toolsFiles = this.endedToolsFiles ?? this.currentToolsFiles()): Promise<void> {
    this.startupReady = false
    const processDirectory = this.privateProcessDirectory
    this.privateProcessDirectory = undefined
    const privateAgent = this.privateAgent
    this.privateAgent = undefined
    const sessionDirectory = this.privateSessionDirectory
    this.privateSessionDirectory = undefined
    // Void proof and outstanding tokens before teardown can settle requests.
    this.instructionDelivery.advanceGeneration()
    try {
      this.readline?.close()
    } catch {
      // Already closed
    }
    this.readline = null
    this.process = null

    this.rejectStoppedRequests()
    forgetLostPrompts(this)
    this.metadata.clear()
    this.promptReports.clear()
    this.unreportedTurns.clear()
    this.sessionUsage.clear()
    this.logDirectory = undefined
    this.promptCallbacks.clear()
    this.promptTokens.clear()
    this.toolsReadyListeners.clear()
    this.availableTools = []
    this.sessionTools.clear()
    this.sessionMcpEntries.clear()
    this.sessionBridgePaths.clear()
    this.toolsSnapshots.clear()
    this.historyTools.clear()
    this.sessionReplacements.clear()
    this.clearedPrefixes.clear()
    this.v3Sessions.clear()
    this.compatibilityObserver = undefined
    this.v3StartupReady = false
    if (this.temporaryBridgeDirectory) {
      this.temporaryBridgeDirectory = undefined
      this.resolvedBridgePath = undefined
      this.verifyResolvedBridge = undefined
      this.bridgeVerificationStub = undefined
      const cleanup = this.temporaryBridgeCleanup
      this.temporaryBridgeCleanup = undefined
      try { cleanup?.() } catch { /* best effort */ }
    }
    this.startedToolless = false

    await this.stopIPCServer()

    this.toolsFilePath = null
    this.endedToolsFiles = undefined
    for (const filePath of toolsFiles) if (this.sessionToolsFiles.has(filePath)) removeTrackedToolsFile(this, filePath)

    privateAgent?.cleanup()
    sessionDirectory?.cleanup()
    processDirectory?.cleanup()
  }

  // -------------------------------------------------------------------------
  // Session management
  // -------------------------------------------------------------------------

  async createSession(): Promise<ACPSession> {
    return this.sendNewSession()
  }

  private sessionOptions(): ACPClientOptions {
    return { ...this.options, cwd: this.privateSessionDirectory?.directory ?? this.options.cwd }
  }

  private async sendNewSession(mcpServers: AcpStdioMcpServer[] = [], toolsFilePath?: string): Promise<ACPSession> {
    this.assertV3Started()
    const scoped = engineFor(this).scopedTools
    const ticket = scoped ? this.v3Sessions.beginCreation() : undefined
    let sessionId: string | undefined
    let registration: V3SessionEntry | undefined
    try {
      const result = await this.sendRequest(
        "session/new",
        engineFor(this).newSessionParams(this.sessionOptions(), mcpServers)
      )
      const session = result as ACPSession
      if (
        !session ||
        typeof session !== "object" ||
        typeof session.sessionId !== "string" ||
        (scoped && !session.sessionId)
      ) {
        throw new KiroACPError("Invalid response from session/new: missing sessionId", -1)
      }
      sessionId = session.sessionId
      const entry = scoped
        ? this.v3Sessions.begin(sessionId, inlineAgentId(this.options), mcpServers[0]?.name, false, ticket)
        : undefined
      if (!scoped) this.verifySessionAgent(session)
      registration = entry
      if (entry && toolsFilePath && mcpServers.length) this.sessionBridgePaths.set(sessionId, toolsFilePath)
      if (entry) this.rememberHistoryTools(sessionId, toolsFilePath)
      if (entry) this.v3Sessions.complete(entry, session)
      else engineFor(this).checkSessionMode(session, this.options)
      this.sessionMcpEntries.set(sessionId, mcpServers)
      if (entry) {
        await this.v3Sessions.waitForReady(entry)
        this.assertSessionOpened(sessionId, entry)
        this.publishSessionTools(sessionId)
      }
      return session
    } catch (error) {
      if (scoped && sessionId && registration && this.v3Sessions.get(sessionId) === registration) {
        if (error instanceof KiroModeError) this.v3Sessions.fail(sessionId, error.modeCause)
        await retireSession(this, sessionId)
      }
      throw error
    } finally {
      if (ticket) this.v3Sessions.endCreation(ticket)
    }
  }

  // Rebuild this session's bridge from its recorded tools file unless a new one replaces it.
  async loadSession(sessionId: string, toolsFilePath?: string): Promise<ACPSession> {
    this.assertV3Started()
    if (engineFor(this).scopedTools && this.v3Sessions.isForgotten(sessionId)) throw new KiroModeError("closed-session")
    this.assertSessionIdle(sessionId)
    const previousPath = engineFor(this).scopedTools ? this.sessionBridgePaths.get(sessionId) : undefined
    const recorded = this.sessionMcpEntries.get(sessionId)?.[0]?.args
    const effectivePath = previousPath ?? toolsFilePath ?? recorded?.[recorded.indexOf("--tools") + 1]
    const mcpServers = effectivePath ? this.mcpEntriesForToolsFile(effectivePath) : []
    if (toolsFilePath && !previousPath && this.sessionUsable(sessionId, "prompt") && engineFor(this).scopedTools)
      await unloadSession(this, sessionId)
    const current = this.v3Sessions.get(sessionId)
    if (current && current.status.kind !== "ready") throw new KiroModeError("registration-conflict")
    if (previousPath && toolsFilePath && previousPath !== toolsFilePath) {
      const bytes = readFileSync(toolsFilePath, "utf8")
      writeTrackedToolsFile(this, previousPath, bytes, this.sessionToolsFiles.has(previousPath))
    }
    const scoped = engineFor(this).scopedTools
    const entry = scoped
      ? this.v3Sessions.begin(sessionId, inlineAgentId(this.options), mcpServers[0]?.name, true)
      : undefined
    if (entry && effectivePath && mcpServers.length) this.sessionBridgePaths.set(sessionId, effectivePath)
    if (entry) this.sessionMedia.set(sessionId, { pdfChars: 0, imageChars: 0, loaded: true })
    try {
      const result = await this.sendRequest(
        "session/load",
        engineFor(this).loadParams(sessionId, this.sessionOptions(), mcpServers)
      )
      const session = result as ACPSession
      if (!session || typeof session !== "object")
        throw new KiroACPError("Invalid response from session/load: expected object", -1)
      if (!session.sessionId) session.sessionId = sessionId
      if (scoped && session.sessionId !== sessionId) throw new KiroModeError("registration-conflict")
      if (!scoped) this.verifySessionAgent(session)
      if (entry) this.v3Sessions.complete(entry, session)
      else engineFor(this).checkSessionMode(session, this.options)
      this.sessionMcpEntries.set(session.sessionId, mcpServers)
      if (entry) this.rememberHistoryTools(sessionId, effectivePath)
      if (entry) {
        await this.v3Sessions.waitForReady(entry)
        this.assertSessionOpened(sessionId, entry)
        this.publishSessionTools(sessionId)
      }
      return session
    }
    catch (error) {
      if (scoped && entry && !this.closingSessions && this.v3Sessions.get(sessionId) === entry) {
        if (error instanceof KiroModeError) this.v3Sessions.fail(sessionId, error.modeCause)
        await retireSession(this, sessionId)
      }
      throw error
    }
  }

  private pendingPrompts(): string[] {
    return [...this.pending.values()].flatMap(request =>
      request.method === "session/prompt" && request.sessionId ? [request.sessionId] : []
    )
  }

  private failAgent(message: string): KiroACPConnectionError {
    const error = this.agentFailure ??= new KiroACPConnectionError(message, "agent-isolation")
    processFailed(this, true, this.pendingPrompts())
    this.running = false
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer ?? undefined); pending.reject(error)
    }
    this.pending.clear()
    const proc = this.process
    const previous = this.agentTeardown, toolsFiles = this.currentToolsFiles()
    this.agentTeardown = (async () => {
      await previous
      if (!proc || await this.terminateProcess(proc, false))
        await preserveLostPrompts(this, () => this.releaseResources(toolsFiles))
      else await this.stopIPCServer()
    })()
    return error
  }

  // Check the launch nonce and external names before prompting so unproven profiles refuse;
  // agentless clients bypass this check, and unknown built-ins alone do not refuse.
  private verifySessionAgent(session: ACPSession): void {
    if (this.agentFailure) throw this.agentFailure
    if (!this.options.agent) return
    if (session.modes?.currentModeId !== this.agentName) {
      throw this.failAgent(
        `kiro-cli ${this.kiroVersion} did not select the private agent "${this.agentName}" (got "${session.modes?.currentModeId ?? "missing"}"). ${PRIVATE_AGENT_UPDATE_HINT}`
      )
    }
    const modes = session.modes.availableModes
    let unexpected: string[] = []
    let invalid = !Array.isArray(modes)
    if (!invalid) {
      const own = modes.filter(mode => mode?.id === this.agentName)
      invalid = !this.agentDescription || own.length !== 1 || own[0]?.description !== this.agentDescription ||
        modes.some(mode => typeof mode?.id !== "string" || typeof mode.name !== "string") ||
        new Set(modes.map(mode => mode?.id)).size !== modes.length
      try {
        const external = externalAgentNames(this.options.cwd)
        unexpected = modes
          .filter(mode => mode?.id !== this.agentName && (external.has(mode?.id) || external.has(mode?.name)))
          .map(mode => mode.id)
      } catch (error) {
        throw this.failAgent(
          `kiro-cli ${this.kiroVersion} could not verify external agent inventory: ${(error as Error).message}. ${PRIVATE_AGENT_UPDATE_HINT}`
        )
      }
    }
    if (invalid || unexpected.length) {
      throw this.failAgent(
        `kiro-cli ${this.kiroVersion} did not expose an isolated private agent directory: missing or invalid profile proof, or unexpected mode ids: ${unexpected.length ? unexpected.join(", ") : "none (invalid inventory or private profile nonce)"}. ${PRIVATE_AGENT_UPDATE_HINT}`
      )
    }
  }

  /** Cached v3 state must authorize host work before delivery; v2 bypasses this check.
   * @internal */
  sessionUsable(sessionId: string, action: "prompt" | "tool" | "approve"): boolean {
    if (!engineFor(this).scopedTools) return true
    const entry = this.v3Sessions.get(sessionId)
    return this.running && this.v3StartupReady && entry?.status.kind === "ready" &&
      (action === "prompt" || (!!this.options.agent && !!entry.serverName && !this.clearingSessions.has(sessionId)))
  }

  // Output read after a crash still counts; tools and approvals need a live process.
  private outputUsable(sessionId: string): boolean {
    return this.sessionUsable(sessionId, "prompt") ||
      this.draining && this.v3StartupReady && this.v3Sessions.isReady(sessionId)
  }

  /** Refuse an unusable session without repair, asynchronous work or filesystem access.
   * @internal */
  assertSessionMode(sessionId: string): void {
    if (engineFor(this).scopedTools && !this.sessionUsable(sessionId, "prompt")) {
      if (!this.v3StartupReady) throw new KiroModeError("startup-incomplete")
      if (!this.running) throw new KiroACPConnectionError("Client is not running")
      throw this.v3Sessions.error(sessionId)
    }
  }

  /** Capture the registered identity before an operation can wait.
   * @internal */
  getSessionGeneration(sessionId: string): object | undefined { return this.v3Sessions.get(sessionId) }

  /** Recheck identity before accepting delayed results so replaced registrations refuse.
   * @internal */
  assertSessionAction(sessionId: string, generation: object | undefined): void {
    if (!engineFor(this).scopedTools) return
    this.assertSessionMode(sessionId)
    if (!generation || generation !== this.v3Sessions.get(sessionId)) throw new KiroModeError("registration-conflict")
  }

  private assertSessionOpened(sessionId: string, entry: V3SessionEntry): void {
    if (this.v3Sessions.get(sessionId) !== entry || !this.outputUsable(sessionId))
      this.assertSessionAction(sessionId, entry)
  }

  /** Return an idle, ready resident session without reading Kiro or the filesystem.
   * @internal */
  getResidentSession(sessionId: string): ACPSession | undefined {
    return this.sessionUsable(sessionId, "prompt") &&
      !this.promptTokens.has(sessionId) &&
      !this.clearingSessions.has(sessionId)
      ? this.v3Sessions.get(sessionId)?.session
      : undefined
  }

  /** Check v3 turn ownership before refresh so busy sessions cannot replace bridge definitions.
   * @internal */
  assertSessionIdle(sessionId: string): void {
    if (engineFor(this).scopedTools && this.promptTokens.has(sessionId))
      throw new KiroACPError("Prompt already in progress", -1)
    if (engineFor(this).scopedTools && this.clearingSessions.has(sessionId))
      throw new KiroACPError("Session history is being cleared", -1, { reason: "session-busy" })
    if (engineFor(this).scopedTools && this.compactingSessions.has(sessionId))
      throw new KiroACPError("Session history is being compacted", -1, { reason: "session-busy" })
  }

  /** Read the retained tools path only for an idle, ready v3 session.
   * @internal */
  getSessionToolsFilePath(sessionId: string): string | undefined {
    return engineFor(this).scopedTools && this.sessionUsable(sessionId, "prompt") && !this.promptTokens.has(sessionId)
      ? this.sessionBridgePaths.get(sessionId) : undefined
  }

  /** Cached readiness and path ownership must authorize v3 binding before routing.
   * @internal */
  bindBridgeGeneration(sessionId: string, generation: string): void {
    if (!engineFor(this).scopedTools) return
    this.assertSessionMode(sessionId)
    if (!this.sessionBridgePaths.has(sessionId) || typeof generation !== "string" || !generation)
      throw new KiroModeError("own-tools-missing")
    this.v3Sessions.get(sessionId)!.bridgeGeneration = generation
  }

  /** Read the same retired-call cache even while the IPC transport is stopped.
   * @internal */
  hasRetiredToolCall(callId: string): boolean {
    return engineFor(this).scopedTools
      ? this.retiredToolCalls?.has(callId) === true
      : this.ipcServer?.hasRetiredCall(callId) === true
  }

  // Recheck cached ownership before v3 IPC delivery so missing or changed proof refuses.
  private bridgeCallUsable(call: Pick<PendingToolCall, "callId" | "laneId" | "laneGeneration">): boolean {
    if (
      typeof call.laneId !== "string" ||
      typeof call.laneGeneration !== "string" ||
      !call.laneId ||
      !call.laneGeneration
    )
      return false
    const sessionId = [...this.sessionBridgePaths].find(([, path]) => path === call.laneId)?.[0]
    if (!sessionId || !this.sessionUsable(sessionId, "tool")) return false
    const generation =
      this.v3Sessions.get(sessionId)?.bridgeGeneration ?? this.ipcServer?.getLaneRouter().getLaneGeneration(call.laneId)
    return generation !== undefined && generation === call.laneGeneration
  }

  private cancelSessionCalls(sessionId: string): void {
    if (!engineFor(this).scopedTools) {
      for (const server of this.sessionMcpEntries.get(sessionId) ?? []) {
        const index = server.args.indexOf("--tools")
        const path = index >= 0 ? server.args[index + 1] : undefined
        if (path) this.ipcServer?.cancelLane?.(path)
      }
      return
    }
    const path = this.sessionBridgePaths.get(sessionId)
    if (path) this.ipcServer?.cancelLane?.(path, this.v3Sessions.get(sessionId)?.bridgeGeneration)
  }

  /** Close a registered v3 session and forget its local state, even when Kiro refuses the close. */
  async closeSession(sessionId: string): Promise<void> {
    await retireSession(this, sessionId, {
      keepTurn: false,
      error: new KiroACPError("Session was closed", -1, { reason: "session-closed" })
    })
  }

  /** @internal */
  discardCancelledPrompt(sessionId: string): void {
    this.cancelSessionCalls(sessionId)
    this.rejectSessionRequests(sessionId, new KiroACPError("Prompt was cancelled", -1))
    this.ipcServer?.getLaneRouter().unregister(sessionId)
    this.forgetSession(sessionId)
  }

  private forgetSession(sessionId: string): void {
    this.instructionDelivery.forget(sessionId)
    this.promptCallbacks.delete(sessionId)
    this.promptTokens.delete(sessionId)
    this.metadata.delete(sessionId)
    this.promptReports.delete(sessionId)
    this.unreportedTurns.delete(sessionId)
    this.sessionMedia.delete(sessionId)
    this.sessionUsage.delete(sessionId)
    this.sessionMcpEntries.delete(sessionId)
    this.sessionBridgePaths.delete(sessionId)
    this.sessionTools.delete(sessionId)
    // A forgotten v2 session can still be loaded again.
    if (engineFor(this).scopedTools) this.requestEfforts.delete(sessionId)
    this.availableTools = [...this.sessionTools.values()].flat()
  }

  private rejectSessionRequests(sessionId: string, error: Error): void {
    for (const [id, pending] of this.pending) {
      if (pending.sessionId !== sessionId || pending.method === "session/close") continue
      this.pending.delete(id)
      clearTimeout(pending.timer ?? undefined)
      pending.reject(error)
    }
  }

  private invalidateSession(sessionId: string, cause: V3SessionCause): void {
    const entry = this.v3Sessions.get(sessionId)
    if (!entry || entry.status.kind === "closing" || this.closingSessions) return
    this.v3Sessions.fail(sessionId, cause)
    this.invalidateInstructions(sessionId)
    void retireSession(this, sessionId)
  }

  private publishSessionTools(sessionId: string): void {
    const tools = this.v3Sessions.get(sessionId)?.tools
    if (!tools || !this.v3Sessions.isReady(sessionId)) return
    this.sessionTools.set(sessionId, tools)
    this.availableTools = [...this.sessionTools.values()].flat()
    for (const listener of this.toolsReadyListeners)
      this.callHost("tools listener", () => listener(tools, sessionId))
  }

  private sendSessionRequest(
    method: string,
    params: { sessionId: string; [key: string]: unknown },
    timeoutMs?: number
  ): Promise<unknown> {
    const send = () =>
      timeoutMs === undefined ? this.sendRequest(method, params) : this.sendRequest(method, params, timeoutMs)
    if (!engineFor(this).scopedTools) return send()
    this.assertSessionMode(params.sessionId)
    const generation = this.getSessionGeneration(params.sessionId)
    return send().then(result => {
      this.assertSessionAction(params.sessionId, generation)
      return result
    })
  }

  // Check startup proof before v3 session operations so reset or incomplete proof refuses sends.
  private assertV3Started(): void {
    if (engineFor(this).scopedTools && !this.v3StartupReady) throw new KiroModeError("startup-incomplete")
  }

  // -------------------------------------------------------------------------
  // Prompting
  // -------------------------------------------------------------------------

  /**
   * Consult before constructing a fresh prompt. Exact acknowledged text is
   * suppressed only in the same session/process/invalidation state and below
   * the high-water percentage (default 70). In-flight sends never establish
   * proof. Empty text returns false without changing delivery state.
   */
  needsInstructions(sessionId: string, text: string, options: { highWater?: number } = {}): boolean {
    return this.instructionDelivery.needsInstructions(sessionId, text, options)
  }

  /**
   * Open immediately before sending an instruction-bearing prompt or replay.
   * Different text voids previous proof; only this session's latest token can
   * acknowledge. Skip this method for block-free prompts and empty text.
   */
  openInstructionDelivery(sessionId: string, text: string): InstructionDeliveryToken {
    return this.instructionDelivery.open(sessionId, text)
  }

  /**
   * Acknowledge only the token's own resolved prompt. Non-cancelled completion,
   * latest-token identity and unchanged generation/invalidation/epoch are required
   * before proof is written. Returns false for stale/cancelled tokens without
   * overwriting newer proof. For an aborted/rejected prompt use fail instead.
   * Synchronous: creates no derived promise or unhandled rejection.
   */
  acknowledgeInstructionDelivery(token: InstructionDeliveryToken, stopReason: string): boolean {
    return this.instructionDelivery.acknowledge(token, stopReason)
  }

  /** Settle an aborted/rejected send; never restore voided or overwrite newer proof. */
  failInstructionDelivery(token: InstructionDeliveryToken): void {
    this.instructionDelivery.fail(token)
  }

  /** Invalidate one session, or advance the client-wide epoch when no id is known. */
  invalidateInstructions(sessionId?: string): void {
    if (sessionId) this.instructionDelivery.invalidate(sessionId)
    else this.instructionDelivery.invalidateAll()
  }

  async prompt(options: PromptOptions): Promise<{ stopReason: string }> {
    const { sessionId, prompt, onUpdate, signal } = options
    this.assertV3Started()
    if (engineFor(this).scopedTools && this.clearingSessions.has(sessionId))
      throw new KiroACPError("Session history is being cleared", -1, { reason: "session-busy" })
    if (engineFor(this).scopedTools && this.compactingSessions.has(sessionId))
      throw new KiroACPError("Session history is being compacted", -1, { reason: "session-busy" })
    this.assertSessionMode(sessionId)
    if (engineFor(this).scopedTools && this.promptTokens.has(sessionId))
      throw new KiroACPError("Prompt already in progress", -1)
    if (engineFor(this).scopedTools) {
      const previous = this.metadata.get(sessionId)
      this.metadata.set(sessionId, {
        sessionId,
        contextUsagePercentage: previous?.contextUsagePercentage,
        contextWindow: previous?.contextWindow
      })
    }

    this.promptReports.delete(sessionId)
    const token = Symbol()
    this.promptTokens.set(sessionId, token)
    this.promptCallbacks.set(sessionId, onUpdate)

    let abortHandler: (() => void) | undefined
    if (signal) {
      abortHandler = () => {
        this.cancelSessionCalls(sessionId)
        if (!this.running) {
          for (const [id, pending] of this.pending) {
            if (pending.method !== "session/prompt" || pending.sessionId !== sessionId) continue
            this.pending.delete(id)
            clearTimeout(pending.timer ?? undefined)
            pending.reject(new KiroACPConnectionError("Client is not running"))
          }
          return
        }
        for (const pending of this.pending.values())
          if (pending.method === "session/prompt" && pending.sessionId === sessionId) pending.cancelled = true
        this.sendNotification("session/cancel", { sessionId })
      }
      if (signal.aborted) {
        this.promptCallbacks.delete(sessionId)
        this.promptTokens.delete(sessionId)
        throw new KiroACPError("Prompt aborted before sending", -1)
      }
      signal.addEventListener("abort", abortHandler, { once: true })
    }

    try {
      if (engineFor(this).scopedTools) for (const block of prompt) this.countMedia(sessionId, block)
      // No timeout — tool execution can take arbitrarily long.
      // The abort signal is the proper cancellation mechanism.
      const result = await this.sendRequest(
        "session/prompt",
        { sessionId, prompt },
        0,
      )
      const promptResult = result as { stopReason: string }
      if (!this.outputUsable(sessionId)) this.assertSessionMode(sessionId)
      if (promptResult?.stopReason === "cancelled") this.cancelSessionCalls(sessionId)
      if (!promptResult || typeof promptResult !== "object" || typeof promptResult.stopReason !== "string") {
        throw new KiroACPError("Invalid response from session/prompt: missing stopReason", -1)
      }
      return promptResult
    } finally {
      // Only the current prompt may clear its handler; callback swaps keep this token.
      if (this.promptTokens.get(sessionId) === token) {
        this.promptTokens.delete(sessionId)
        this.promptCallbacks.delete(sessionId)
      }
      if (signal && abortHandler) {
        signal.removeEventListener("abort", abortHandler)
      }
    }
  }

  // -------------------------------------------------------------------------
  // Model & mode switching
  // -------------------------------------------------------------------------

  async setModel(sessionId: string, modelId: string): Promise<void> {
    if (engineFor(this).config) {
      const generation = this.getSessionGeneration(sessionId)
      this.assertSessionAction(sessionId, generation)
      await this.waitForModelOption(sessionId, modelId)
      this.assertSessionAction(sessionId, generation)
      await this.setConfigOption(sessionId, "model", modelId)
      if (this.v3Sessions.get(sessionId)?.session?.models.currentModelId !== modelId) {
        throw new KiroACPError("Model selection was not confirmed", -1, { reason: "model-not-confirmed" })
      }
      this.forgetContextWindow(sessionId)
      return
    }
    const { success, message } = await this.executeCommand(sessionId, "model", { value: modelId })
    if (!success && /Failed to fetch models/.test(message) && await keyRejected(this)) throw rejectedKeyError()
    if (!success)
      throw new KiroACPError(`Model selection was not confirmed: ${message}`, -1, { reason: "model-not-confirmed" })
    this.forgetContextWindow(sessionId)
  }

  // The last report describes the previous model.
  private forgetContextWindow(sessionId: string): void {
    const metadata = this.metadata.get(sessionId)
    if (metadata?.contextWindow !== undefined)
      this.metadata.set(sessionId, { ...metadata, contextWindow: undefined })
  }

  /** Wait for settled catalogue evidence so an unresolved model id cannot authorize a send.
   * @internal */
  async waitForModelOption(sessionId: string, requestedModel?: string, signal?: AbortSignal): Promise<void> {
    const config = engineFor(this).config
    if (!config) return
    let models: Model[] = [], ready = false
    // With a key the log tells a rejection from a slow list, so a slow one gets more time.
    const waits = startedApiKey(this) ? [2000, 6000] : [2000]
    for (const timeoutMs of waits) {
      ready = await this.waitForConfig(sessionId, session => config.catalogReady(session), timeoutMs, signal)
      this.assertSessionMode(sessionId)
      models = this.v3Sessions.get(sessionId)?.session?.models.availableModels ?? []
      ready ||= requestedModel !== undefined && models.length === 1 && models[0]?.modelId === requestedModel
      if (ready) break
      if (await keyRejected(this)) throw rejectedKeyError()
    }
    if (!ready) {
      throw new KiroACPError(`Model options did not become available within ${waits.reduce((sum, ms) => sum + ms)}ms`, -1, {
        reason: "model-options-unavailable"
      })
    }
    if (requestedModel !== undefined && !models.some(model => model.modelId === requestedModel)) {
      throw new KiroACPError(`Unknown model id: ${JSON.stringify(requestedModel)}`, -1, { reason: "unknown-model" })
    }
  }

  private waitForConfig(
    sessionId: string,
    ready: (session: ACPSession) => boolean,
    timeoutMs = 2000,
    signal?: AbortSignal
  ): Promise<boolean> {
    this.assertSessionMode(sessionId)
    const entry = this.v3Sessions.get(sessionId)!
    if (entry.session && ready(entry.session)) return Promise.resolve(true)
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>
      let unsubscribe = () => {}
      const onAbort = () => check()
      const stop = () => { clearTimeout(timer); unsubscribe(); signal?.removeEventListener("abort", onAbort) }
      const check = (expired = false) => {
        try {
          signal?.throwIfAborted()
          this.assertSessionAction(sessionId, entry)
          if (!expired && (!entry.session || !ready(entry.session))) return
          stop()
          resolve(!expired)
        } catch (error) { stop(); reject(error) }
      }
      signal?.addEventListener("abort", onAbort)
      unsubscribe = this.v3Sessions.watch(entry, () => check())
      timer = setTimeout(() => check(true), timeoutMs)
      check()
    })
  }

  async setEffort(sessionId: string, level: KiroEffort): Promise<CommandResult> {
    const config = engineFor(this).config
    if (config) {
      const generation = this.getSessionGeneration(sessionId)
      await this.waitForConfig(
        sessionId,
        session =>
          session.configOptions?.some(option => option.id === "effortLevel") === true ||
          config.supportsEffort(session) === false
      )
      this.assertSessionAction(sessionId, generation)
      const session = this.v3Sessions.get(sessionId)!.session!
      const effort = session.configOptions?.find(option => option.id === "effortLevel")
      if (!effort) return config.supportsEffort(session) === false
        ? { success: false, message: "The selected model has no effort levels" }
        : { success: false, message: "Effort options did not become available within 2000ms" }
      if (!effort.options?.some(option => option.value === level))
        return { success: false, message: `Unknown effort level: ${JSON.stringify(level)}` }
      if (effort.currentValue !== level) await this.sendEffortOption(sessionId, level)
      if (config.effortOptions(session)?.baselineEffort !== level)
        return { success: false, message: `Effort selection was not confirmed: ${JSON.stringify(level)}` }
      this.requestEfforts.delete(sessionId)
      return { success: true, message: "" }
    }
    return this.executeCommand(sessionId, "effort", { value: level })
  }

  private async sendEffortOption(sessionId: string, level: KiroEffort): Promise<void> {
    try { await this.setConfigOption(sessionId, "effortLevel", level) } catch (error) {
      // Without an answer the level is unknown, so the next choice must not be skipped as already set.
      const option = this.v3Sessions.get(sessionId)?.session?.configOptions?.find(option => option.id === "effortLevel")
      if (option && !isKiroReply(error)) option.currentValue = ""
      throw error
    }
  }

  /** Set the effort of a request and remember that it is not the host's.
   * @internal */
  async setRequestEffort(sessionId: string, level: KiroEffort): Promise<CommandResult> {
    const remember = () => {
      this.requestEfforts.add(sessionId)
      if (this.requestEfforts.size > 1024) this.requestEfforts.delete(this.requestEfforts.values().next().value!)
    }
    try {
      const result = await this.setEffort(sessionId, level)
      if (result.success) remember()
      return result
    } catch (error) {
      // Without an answer Kiro may have applied it.
      if (!isKiroReply(error) && !(error instanceof KiroModeError)) remember()
      throw error
    }
  }

  /** Take back the effort of an earlier request: v3 sets the model's listed default, v2 selects the model again.
   * @internal */
  async takeBackEffort(sessionId: string, modelId: string, signal?: AbortSignal): Promise<void> {
    if (!this.requestEfforts.has(sessionId) || signal?.aborted) return
    const config = engineFor(this).config
    if (!config) {
      // Not setModel: the model stays the same, and so does its context window.
      const { success, message } = await this.sendBriefly(
        () => this.executeCommand(sessionId, "model", { value: modelId }), signal)
      if (!success) throw new KiroACPError(message, -1)
      return
    }
    const session = this.v3Sessions.get(sessionId)?.session, current = session && config.effortOptions(session)
    const level = session && config.listModels(session).find(model => model.modelId === modelId)?.baselineEffort
    if (!level) return
    if (!current) throw new KiroACPError("Effort options are not available yet", -1)
    // The session stays marked, since v3 also keeps this default when the model changes.
    if (current.baselineEffort === level) return
    await this.sendBriefly(() => this.sendEffortOption(sessionId, level), signal)
    if (config.effortOptions(session)?.baselineEffort !== level)
      throw new KiroACPError(`Effort selection was not confirmed: ${JSON.stringify(level)}`, -1)
  }

  // Give a request up after ten seconds or a cancel; its late reply is then ignored.
  private async sendBriefly<T>(send: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const id = this.nextId, work = send(), request = this.pending.get(id)
    const giveUp = () => {
      if (!request || !this.pending.delete(id)) return
      clearTimeout(request.timer ?? undefined)
      request.reject(new KiroACPError(`Request was given up: ${request.method}`, -1))
    }
    const timer = setTimeout(giveUp, 10_000)
    signal?.addEventListener("abort", giveUp, { once: true })
    try { return await work } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", giveUp)
    }
  }

  async requestEffortOptions(
    sessionId: string,
  ): Promise<EffortOptionsResult | undefined> {
    const config = engineFor(this).config
    if (config) {
      this.assertSessionMode(sessionId)
      const session = this.v3Sessions.get(sessionId)?.session
      return session ? config.effortOptions(session) : undefined
    }
    const result = await this.sendSessionRequest("_kiro.dev/commands/options", {
      sessionId,
      command: "effort",
      partial: "",
    })
    return parseEffortOptions(result)
  }

  private async setConfigOption(sessionId: string, configId: string, value: string): Promise<void> {
    this.assertSessionMode(sessionId)
    const entry = this.v3Sessions.get(sessionId)!
    const previous = entry.configOptions ?? []
    const result = await this.sendSessionRequest("session/set_config_option", { sessionId, configId, value })
    if (!isRecord(result) || !Array.isArray(result.configOptions))
      throw new KiroACPError("Invalid response from session/set_config_option: missing configOptions", -1)
    const event = engineFor(this).sessionEvent?.("session/update", {
      update: { sessionUpdate: "config_option_update", configOptions: result.configOptions }
    })
    if (!event) throw new KiroACPError("Invalid response from session/set_config_option: invalid configOptions", -1)
    const mode = event.kind === "config" ? event.configOptions.find(option => option.id === "mode") : undefined
    const cause =
      event.kind === "failure"
        ? event.cause
        : mode
          ? this.v3Sessions.observe(sessionId, { kind: "mode", modeId: mode.currentValue })
          : undefined
    if (cause) { this.invalidateSession(sessionId, cause); throw new KiroModeError(cause) }
    if (event.kind === "config") {
      const reply = event.configOptions, current = entry.configOptions ?? []
      const value = (options: SessionConfigOption[], id: string) => options.find(option => option.id === id)?.currentValue
      // A value notified after the request is newer than the reply; effort belongs to its model.
      const newer = new Set(current.map(option => option.id).filter(id =>
        value(current, id) !== value(previous, id) && value(current, id) !== value(reply, id)))
      const model = value(reply, "model")
      if (newer.has("model")) newer.add("effortLevel")
      else if (model !== undefined && model !== value(current, "model")) newer.delete("effortLevel")
      const configOptions = [
        ...reply.filter(option => !newer.has(option.id)),
        ...current.filter(option => newer.has(option.id))
      ]
      this.v3Sessions.observe(sessionId, { kind: "config", configOptions })
    }
    this.assertSessionAction(sessionId, entry)
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    if (!engineFor(this).scopedTools && this.options.agent && modeId !== this.agentName)
      throw new KiroACPConnectionError("Refusing to switch away from the private agent", "agent-isolation")
    if (engineFor(this).scopedTools) {
      this.assertSessionMode(sessionId)
      if (modeId !== this.v3Sessions.get(sessionId)?.modeId) throw new KiroModeError("foreign-mode-selection")
    }
    await this.sendSessionRequest("session/set_mode", { sessionId, modeId })
  }

  async steer(sessionId: string, text: string): Promise<boolean> {
    const result = await this.sendSessionRequest("_session/steer", { sessionId, message: text }, 10_000)
    return typeof result === "object" && result !== null && (result as { queued?: unknown }).queued === true
  }

  async clearSteers(sessionId: string): Promise<void> {
    await this.sendSessionRequest("_session/steer/clear", { sessionId }, 10_000)
  }

  onSteeringInjected(listener: (sessionId: string, text: string) => void): () => void {
    this.steeringListeners.add(listener)
    return () => { this.steeringListeners.delete(listener) }
  }

  // -------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------

  async executeCommand(
    sessionId: string,
    command: string,
    args: Record<string, unknown> = {},
  ): Promise<CommandResult> {
    const history = engineFor(this).historyCommand?.(command, sessionId)
    if (history) {
      const current = this.getSessionReplacement(sessionId)
      if (history.kind === "clear" && (this.clearingSessions.has(current) || this.queuedClears.has(current)))
        throw new KiroACPError("Cannot clear a session while clear is in progress", -1, { reason: "session-busy" })
      if (history.kind === "clear") this.queuedClears.add(current)
      const keys = [
        ...sessionMappingKeys(this, current).map(key => `affinity:${key}`),
        `session:${sessionId}`,
        `session:${current}`]
      return withConversationLocks(this, keys, async () => {
        const target = this.getSessionReplacement(sessionId)
        if (history.kind === "clear") return this.clearSession(target)
        this.assertSessionIdle(target)
        const path = this.sessionBridgePaths.get(target)
        if (path && this.ipcServer?.hasPendingLane?.(path))
          throw new KiroACPError("Session has pending tool work", -1, { reason: "session-busy" })
        this.compactingSessions.add(target)
        try {
          const result = await this.sendSessionRequest(history.method, { ...history.params, sessionId: target })
          if (!isRecord(result) || result.success !== undefined && typeof result.success !== "boolean")
            throw new KiroACPError("Invalid response from session compact: invalid success field", -1)
          return this.maskFailedCommand({
            ...result,
            success: result.success !== false,
            message: typeof result.message === "string" ? result.message : ""
          })
        } finally { this.compactingSessions.delete(target) }
      }).finally(() => { if (history.kind === "clear") this.queuedClears.delete(current) })
    }
    const result = await this.sendSessionRequest("_kiro.dev/commands/execute", {
      sessionId,
      command: { command, args },
    })
    const commandResult = result as CommandResult
    if (!commandResult || typeof commandResult !== "object" || typeof commandResult.success !== "boolean") {
      throw new KiroACPError("Invalid response from commands/execute: missing success field", -1)
    }
    if (command === "clear" && commandResult.success) {
      cancelLostTurns(this, sessionId)
      consumeLostPrompt(this, sessionId)
    }
    // Kiro v2 drops the effort when a model is selected; without a value both commands only ask.
    if (commandResult.success && args.value && (command === "effort" || command === "model" && !engineFor(this).config))
      this.requestEfforts.delete(sessionId)
    return this.maskFailedCommand(commandResult)
  }

  private maskFailedCommand(result: CommandResult): CommandResult {
    return result.success ? result : maskApiKey(result, startedApiKey(this))
  }

  /** Resolve a clear replacement without loading the superseded session.
   * @internal */
  getSessionReplacement(sessionId: string): string { return this.sessionReplacements.get(sessionId) ?? sessionId }

  /** Check clear ownership before setup so requests cannot race the user's history reset.
   * @internal */
  assertHistoryIdle(affinityId?: string): void {
    if (!engineFor(this).scopedTools || !affinityId) return
    for (const id of this.clearingSessions) {
      if (sessionMappingKeys(this, id).includes(affinityId))
        throw new KiroACPError("Session history is being cleared", -1, { reason: "session-busy" })
    }
  }

  /** Undefined means not cleared; null means the cleared session still awaits its first query.
   * @internal */
  getClearPrefix(sessionId: string): ClearBoundary | null | undefined { return this.clearedPrefixes.get(sessionId) }

  /** Keep only hashes of pre-clear history for anonymous/configured requests.
   * @internal */
  setClearPrefix(sessionId: string, boundary: ClearBoundary): void {
    this.clearedPrefixes.set(sessionId, boundary)
    if (this.clearedPrefixes.size > 1024) this.clearedPrefixes.delete(this.clearedPrefixes.keys().next().value!)
  }

  /** Snapshot definitions before retirement so recovery needs no surviving bridge file.
   * @internal */
  cacheToolsFile(path: string, tools: MCPToolDefinition[]): void {
    if (!engineFor(this).scopedTools) return
    this.toolsSnapshots.set(path, tools)
    for (const [id, owned] of this.sessionBridgePaths) if (owned === path) this.rememberHistoryTools(id, path)
  }

  private rememberHistoryTools(sessionId: string, path?: string): void {
    // Snapshot before retirement so missing files cannot erase definitions needed for recovery.
    let tools = path ? this.toolsSnapshots.get(path) : undefined
    if (path && !tools) {
      try {
        const file = JSON.parse(readFileSync(path, "utf8")); if (Array.isArray(file.tools)) tools = file.tools
      } catch {}
    }
    this.historyTools.delete(sessionId)
    this.historyTools.set(sessionId, tools ?? [])
    if (this.historyTools.size > 1024) this.historyTools.delete(this.historyTools.keys().next().value!)
  }

  private async clearSession(requested: string): Promise<CommandResult> {
    const previous = this.getSessionReplacement(requested)
    const bridge = this.sessionBridgePaths.get(previous)
    // Check ownership before mutation so stale generations cannot cancel the user's clear.
    if (
      this.promptTokens.has(previous) ||
      this.clearingSessions.has(previous) ||
      this.compactingSessions.has(previous) || bridge && this.ipcServer?.hasPendingLane?.(bridge)
    )
      throw new KiroACPError(
        "Cannot clear a session while a prompt/tool is running or history mutation is in progress",
        -1,
        { reason: "session-busy" }
      )
    const tools = this.historyTools.get(previous) ?? [], affinities = sessionMappingKeys(this, previous)
    this.clearingSessions.add(previous)
    let replacement: string | undefined
    try {
      await this.withEnsureClientLock(async () => { if (!this.running) await this.start() })
      this.clearingSessions.add(previous)
      let session: ACPSession | undefined
      for (let attempt = 0; attempt < 2; attempt++) {
        const path = this.options.agent ? this.createSessionToolsFilePath(randomBytes(4).toString("hex")) : undefined
        if (path) {
          writeTrackedToolsFile(
            this,
            path,
            JSON.stringify({
              tools,
              cwd: this.options.cwd,
              ipcPort: this.ipcPort,
              ipcSecret: this.ipcServer?.getSecret(),
              refreshOnCall: true, laneGeneration: randomBytes(16).toString("hex") }))
          this.cacheToolsFile(path, tools)
        }
        try { session = path ? await this.createSessionWithToolsPath(path) : await this.createSession(); break }
        catch (error) {
          if (path) this.removeSessionToolsFile(path); if (!(error instanceof KiroModeError) || attempt > 0) throw error
        }
      }
      replacement = session!.sessionId
      this.clearingSessions.add(replacement)
      recordOwnedReplacement(this.options.cwd, previous, replacement)
      const failed: string[] = []
      const changed = replacePersistedSessions(
        this.options.cwd,
        previous,
        replacement,
        inlineAgentId(this.options),
        affinities,
        failed
      )
      for (const affinity of changed) rememberSessionMapping(this, replacement, affinity)
      if (failed.length) {
        if (!changed.length) await retireSession(this, replacement, { keepTurn: false })
        if (changed.length) try { this.options.onSessionReplaced?.(previous, replacement, changed) } catch {}
        const rebound = changed.length ? `; already cleared, now on session ${replacement}: ${changed.join(", ")}` : ""
        return { success: false, message: `Could not save the cleared session for: ${failed.join(", ").replaceAll("\0", " ")}${rebound}` }
      }
      for (const [id, current] of this.sessionReplacements)
        if (current === previous) this.sessionReplacements.set(id, replacement)
      this.sessionReplacements.set(previous, replacement)
      this.clearedPrefixes.set(replacement, null)
      if (this.sessionReplacements.size > 1024)
        this.sessionReplacements.delete(this.sessionReplacements.keys().next().value!)
      if (this.clearedPrefixes.size > 1024) this.clearedPrefixes.delete(this.clearedPrefixes.keys().next().value!)
      try { this.options.onSessionReplaced?.(previous, replacement, changed) } catch {}
      await retireSession(this, previous, { keepTurn: false })
      return { success: true, message: "", data: { sessionId: replacement } }
    } finally {
      this.clearingSessions.delete(previous)
      if (replacement) this.clearingSessions.delete(replacement)
    }
  }

  // -------------------------------------------------------------------------
  // Metadata
  // -------------------------------------------------------------------------

  getMetadata(sessionId: string): SessionMetadata | undefined {
    return this.metadata.get(sessionId)
  }

  /** Take the credits of v2 prompts since the last call; the report of a cancelled one comes after its reply.
   * @internal */
  takePromptReports(sessionId: string): Array<SessionMetadata["meteringUsage"]> | undefined {
    if (engineFor(this).scopedTools) return
    const reports = this.promptReports.get(sessionId) ?? []
    this.promptReports.delete(sessionId)
    return reports
  }

  /** Read the reported context size from cached state.
   * @internal */
  getContextWindow(sessionId: string): number | undefined {
    return this.metadata.get(sessionId)?.contextWindow
  }

  getAllMetadata(): SessionMetadata[] {
    if (engineFor(this).scopedTools)
      return [...new Set([...this.metadata.keys(), ...this.sessionUsage.keys()])].map(sessionId => ({
        ...this.metadata.get(sessionId), sessionId, meteringUsage: this.sessionUsage.get(sessionId),
      }))
    return [...this.metadata.values()]
  }

  /** Read the initialized process's advertised log; missing v3 paths disable stall hints.
   * @internal */
  getStallLog(): { path: string; format: "text" | "jsonl" } | undefined {
    return engineFor(this).stallLog(this.logDirectory)
  }

  /** Read whether the running Kiro takes documents in a prompt; only v3 does.
   * @internal */
  acceptsDocuments(): boolean {
    return engineFor(this).scopedTools && this.embeddedContext
  }

  private countMedia(sessionId: string, block: unknown): void {
    if (!isRecord(block)) return
    const { type, data, resource } = block as unknown as ContentBlock
    const media = this.sessionMedia.get(sessionId) ?? { pdfChars: 0, imageChars: 0, loaded: false }
    if (type === "image" && typeof data === "string") media.imageChars += data.length
    if (type === "resource" && typeof resource?.blob === "string") media.pdfChars += resource.blob.length
    this.sessionMedia.set(sessionId, media)
  }

  /** Read how much media a v3 session holds, rejected and repeated files included.
   * @internal */
  getSessionMedia(sessionId: string): Readonly<SessionMedia> | undefined {
    return this.sessionMedia.get(sessionId)
  }

  // -------------------------------------------------------------------------
  // Health
  // -------------------------------------------------------------------------

  isRunning(): boolean {
    return this.running
  }

  getStderr(): string {
    return withoutPartialKey(this.stderrBuffer, startedApiKey(this))
  }

  private formatRecentStderr(): string {
    const stderr = this.getStderr().trim()
    return stderr ? `\n\nkiro-cli stderr:\n${stderr}` : ""
  }

  private createTimeoutError(method: string, timeoutMs: number): KiroACPError {
    const parts = [`Request timed out after ${timeoutMs}ms: ${method}`]
    if (method === "initialize" || method === "session/new") {
      const detail = this.formatRecentStderr()
      if (detail) {
        parts.push(detail.trimStart())
      }
    }
    return new KiroACPError(parts.join("\n\n"), -1)
  }

  getCwd(): string {
    return this.options.cwd
  }

  getAgentName(): string | undefined {
    if (!this.options.agent) return undefined
    return this.agentName
  }

  /** Return a copy of the construction options (for cloning). */
  getOptions(): ACPClientOptions {
    return { ...this.options }
  }

  /**
   * Create a new ACPClient with the same options.
   * The returned client has an empty delivery ledger and is NOT started — call
   * `start()` separately.
   */
  clone(): ACPClient {
    this.assertNotEnded()
    const clone = new ACPClient(this.getOptions())
    clone.family = this.family
    if (this.engineCommitted) {
      bindEngine(clone, engineFor(this))
      clone.engineCommitted = true
      clone.engineSelection = this.engineSelection
      clone.fallbackReason = this.fallbackReason
    }
    return clone
  }

  getAvailableTools(): AvailableTool[] {
    return [...this.availableTools]
  }

  getToolsFilePath(): string | null {
    return this.toolsFilePath
  }

  private toolsDirectory(): string {
    try { return prepareToolsDirectory(this.options.cwd) } catch (error) {
      throw new KiroACPConnectionError((error as Error).message)
    }
  }

  /**
   * Get or create the tools file path for this client instance.
   * Path: `{private tools directory}/tools-{cwdHash}-{instanceId}.json`
   */
  getOrCreateToolsFilePath(): string {
    if (this.toolsFilePath) { this.sessionToolsFiles.add(this.toolsFilePath); return this.toolsFilePath }

    const toolsDir = this.toolsDirectory()
    const cwdHash = createHash("md5").update(this.options.cwd).digest("hex").slice(0, 8)
    this.toolsFilePath = join(toolsDir, `tools-${cwdHash}-${this.instanceId}.json`)
    this.sessionToolsFiles.add(this.toolsFilePath)
    return this.toolsFilePath
  }

  /**
   * Create a unique tools file path for a specific ACP session.
   * Path: `{private tools directory}/tools-{cwdHash}-{sessionUniqueId}.json`
   */
  createSessionToolsFilePath(sessionUniqueId: string): string {
    const toolsDir = this.toolsDirectory()
    const cwdHash = createHash("md5").update(this.options.cwd).digest("hex").slice(0, 8)
    const filePath = join(toolsDir, `tools-${cwdHash}-${sessionUniqueId}.json`)
    this.sessionToolsFiles.add(filePath)
    return filePath
  }

  removeSessionToolsFile(filePath: string): void {
    this.toolsSnapshots.delete(filePath)
    removeTrackedToolsFile(this, filePath)
  }

  /** Confirm replacement and idle SDK ownership before retiring a legacy bridge.
   * @internal */
  retireLegacyBridge(sessionId: string): boolean {
    if (engineFor(this).scopedTools || this.promptTokens.has(sessionId)) return false
    const entries = this.sessionMcpEntries.get(sessionId) ?? []
    const paths = entries
      .map(entry => entry.args[entry.args.indexOf("--tools") + 1])
      .filter((path): path is string => !!path)
    if (
      !paths.length ||
      paths.some(path => !this.sessionToolsFiles.has(path) || this.ipcServer?.hasPendingLane?.(path))
    )
      return false
    if (
      [...this.sessionMcpEntries].some(
        ([id, servers]) =>
          id !== sessionId && servers.some(entry => paths.includes(entry.args[entry.args.indexOf("--tools") + 1]!))
      )
    )
      return false
    try {
      if (paths.some(path => JSON.parse(readFileSync(path, "utf8")).retireOnRemoval !== true)) return false
    } catch {
      return false
    }
    this.ipcServer?.getLaneRouter().unregister(sessionId)
    for (const path of paths) { this.ipcServer?.cancelLane?.(path); this.removeSessionToolsFile(path) }
    this.forgetSession(sessionId)
    return true
  }

  async createSessionWithToolsPath(toolsFilePath: string): Promise<ACPSession> {
    if (engineFor(this).scopedTools)
      return this.sendNewSession(this.mcpEntriesForToolsFile(toolsFilePath), toolsFilePath)
    const previousLock = this.sessionCreationLock
    let releaseLock: () => void
    this.sessionCreationLock = new Promise<void>((resolve) => {
      releaseLock = resolve
    })

    try {
      await previousLock
      return await this.sendNewSession(this.mcpEntriesForToolsFile(toolsFilePath), toolsFilePath)
    } finally {
      releaseLock!()
    }
  }

  /**
   * Run `fn` under the client-level ensureClient mutex. Serializes
   * start/stop/restart decisions across model instances sharing this client.
   *
   * NOTE: Callers MUST NOT call createSessionWithToolsPath() from within `fn`.
   * ensureClient() runs strictly before createSessionWithToolsPath() in the
   * acquireSession flow (never nested), so the two locks cannot deadlock.
   */
  async withEnsureClientLock<T>(fn: () => Promise<T>): Promise<T> {
    const previousLock = this.ensureClientLock
    let releaseLock: () => void
    this.ensureClientLock = new Promise<void>((resolve) => {
      releaseLock = resolve
    })
    try {
      await previousLock
      return await fn()
    } finally {
      releaseLock!()
    }
  }

  getIpcPort(): number | null {
    return this.ipcPort
  }

  getIpcSecret(): string | null {
    return this.ipcServer?.getSecret() ?? null
  }

  getIPCServer(): IPCServer | null {
    return this.ipcServer
  }

  getLaneRouter(): LaneRouter | null {
    return this.ipcServer?.getLaneRouter() ?? null
  }

  /** Replace the prompt callback for a session (used during resumption). */
  setPromptCallback(sessionId: string, callback: (update: SessionUpdate) => void): void {
    this.promptCallbacks.set(sessionId, callback)
  }

  /**
   * Wait for kiro-cli to send `_kiro.dev/commands/available`.
   * Fires after mode switches and tool list updates.
   *
   * If `expectedTools` is provided, waits until all are present.
   * Resolves with current tools on timeout. Rejects on v3; use `waitForSessionTools` there.
   */
  waitForToolsReady(options?: {
    timeoutMs?: number
    expectedTools?: string[]
  }): Promise<AvailableTool[]> {
    if (engineFor(this).scopedTools) return Promise.reject(new KiroModeError("tools-unobserved"))
    const { timeoutMs = 5000, expectedTools } = options ?? {}

    return new Promise<AvailableTool[]>((resolve) => {
      const timer = setTimeout(() => {
        this.removeToolsReadyListener(handler)
        resolve(this.availableTools)
      }, timeoutMs)

      const handler = (tools: AvailableTool[]): void => {
        if (!expectedTools) {
          clearTimeout(timer)
          this.removeToolsReadyListener(handler)
          resolve(tools)
          return
        }

        const names = new Set(tools.map((t) => t.name))
        const allPresent = expectedTools.every((name) => names.has(name))
        if (allPresent) {
          clearTimeout(timer)
          this.removeToolsReadyListener(handler)
          resolve(tools)
        }
      }
      this.addToolsReadyListener(handler)
    })
  }

  addToolsReadyListener(listener: (tools: AvailableTool[], sessionId?: string) => void): void {
    this.toolsReadyListeners.add(listener)
  }

  removeToolsReadyListener(listener: (tools: AvailableTool[], sessionId?: string) => void): void {
    this.toolsReadyListeners.delete(listener)
  }

  /**
   * Wait until kiro-cli reports, for this session, every expected tool served
   * by the MCP server of `toolsFilePath`.
   *
   * kiro-cli (seen on 3.1.0) reports MCP tool names with characters outside
   * [A-Za-z0-9_-] removed and drops names longer than 64 characters, so expected
   * names are normalized the same way. If none remain there is nothing to wait for.
   *
   * A new session in a running kiro-cli first reports the tools of the
   * previously loaded MCP server; the tools from its own bridge arrive later.
   * Resolves false on timeout.
   */
  waitForSessionTools(
    sessionId: string,
    toolsFilePath: string,
    expectedTools: string[],
    timeoutMs = 5000,
  ): Promise<boolean> {
    this.assertSessionMode(sessionId)
    // Assumes the length limit applies after stripping; a wrong guess only falls back to the timeout.
    const reportedExpectedTools = engineFor(this).scopedTools ? [...new Set(expectedTools)] : [...new Set(expectedTools
      .map((name) => name.replace(/[^A-Za-z0-9_-]/g, ""))
      .filter((name) => name.length > 0 && name.length <= 64))]
    if (reportedExpectedTools.length === 0) return Promise.resolve(true)

    const source = `mcp:${getMcpServerName(this.getAgentName(), toolsFilePath)}`
    const ready = (tools: AvailableTool[] | undefined): boolean => {
      if (!tools) return false
      const names = new Set(tools.filter((t) => t.source === source).map((t) => t.name))
      return reportedExpectedTools.every((name) => names.has(name))
    }

    if (ready(this.sessionTools.get(sessionId))) return Promise.resolve(true)

    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.removeToolsReadyListener(handler)
        resolve(false)
      }, timeoutMs)

      const handler = (tools: AvailableTool[], toolsSessionId?: string): void => {
        if (toolsSessionId !== sessionId || !ready(tools)) return
        if (engineFor(this).scopedTools && !this.sessionUsable(sessionId, "prompt")) return
        clearTimeout(timer)
        this.removeToolsReadyListener(handler)
        resolve(true)
      }
      this.addToolsReadyListener(handler)
    })
  }

  // -------------------------------------------------------------------------
  // Internal: Agent config setup
  // -------------------------------------------------------------------------

  // Keep the shared config server-free; each session registers its own bridge.
  private setupAgentConfig(populatedToolsFilePath?: string): void {
    if (populatedToolsFilePath) {
      const toolsFile = populatedToolsFilePath
      // Inject ipcPort and ipcSecret if the model wrote tools before start() was called
      if (this.ipcPort != null) {
        try {
          const existing = readFileSync(toolsFile, "utf-8")
          const parsed = JSON.parse(existing) as { ipcPort?: number; ipcSecret?: string }
          const secret = this.ipcServer?.getSecret()
          if (parsed.ipcPort !== this.ipcPort || (secret && parsed.ipcSecret !== secret)) {
            ;(parsed as Record<string, unknown>).ipcPort = this.ipcPort
            if (secret) (parsed as Record<string, unknown>).ipcSecret = secret
            const owned = this.sessionToolsFiles.has(toolsFile) || this.toolsFilePath === toolsFile
            writeTrackedToolsFile(this, toolsFile, JSON.stringify(parsed, null, 2), owned)
          }
        } catch {
          // Will be handled by writeToolsFile later
        }
      }
    }

    const config = generateToollessAgentConfig({
      name: this.agentName,
      prompt: this.options.agentPrompt,
    })
    config.description = this.agentDescription = `SDK private agent ${randomBytes(24).toString("hex")}`
    this.privateAgent?.cleanup()
    this.privateAgent = undefined
    this.privateAgent = createPrivateAgent(config, this.options.cwd)
    this.privateAgent.verify()
    this.privateSessionDirectory?.cleanup()
    this.privateSessionDirectory = undefined
    this.privateSessionDirectory = createSessionDirectory(this.options.cwd)
  }

  private resolveBridgePath(): string {
    if (this.resolvedBridgePath) {
      if (!this.verifyResolvedBridge || this.verifyResolvedBridge()) return this.resolvedBridgePath
      this.temporaryBridgeCleanup?.()
      this.resolvedBridgePath = undefined
      this.verifyResolvedBridge = undefined
      this.temporaryBridgeDirectory = undefined
      this.temporaryBridgeCleanup = undefined
    }

    const source = embeddedBridge()
    try {
      const modulePath = typeof import.meta.url === "string" && import.meta.url
        ? fileURLToPath(import.meta.url)
        : typeof __filename === "string" ? __filename : undefined
      const currentDir = modulePath ? dirname(modulePath) : typeof __dirname === "string" ? __dirname : undefined
      if (currentDir && !currentDir.includes("$bunfs")) {
        const directPath = join(currentDir, "mcp-bridge.mjs")
        const info = lstatSync(directPath)
        let trusted = process.platform === "win32"
        if (!trusted && modulePath) {
          const moduleInfo = statSync(modulePath)
          // Group write must grant no access beyond the executing SDK module.
          trusted = moduleInfo.isFile()
            && (info.uid === process.getuid!() || info.uid === 0 || info.uid === moduleInfo.uid)
            && (info.mode & 0o002) === 0
            && ((info.mode & 0o020) === 0 || ((moduleInfo.mode & 0o020) !== 0 && info.gid === moduleInfo.gid))
        }
        const packaged = () => !source || hasBytes(directPath, source.bytes)
        if (info.isFile() && !info.isSymbolicLink() && trusted && packaged()) {
          this.resolvedBridgePath = directPath
          this.verifyResolvedBridge = packaged
          this.bridgeVerificationStub = undefined
          return directPath
        }
      }
    } catch { /* use the embedded bridge */ }

    if (source) {
      try {
        const extracted = extractBridge(source)
        this.resolvedBridgePath = extracted.path
        this.verifyResolvedBridge = extracted.verify
        this.temporaryBridgeDirectory = extracted.temporaryDirectory
        this.temporaryBridgeCleanup = extracted.cleanup
        this.bridgeVerificationStub = source.stub
        return extracted.path
      } catch (error) {
        throw new KiroACPConnectionError((error as Error).message)
      }
    }

    throw new KiroACPConnectionError(
      "No mcp-bridge.mjs next to the SDK module and no embedded bridge source. Build or reinstall kiro-acp-ai-provider.",
    )
  }

  // -------------------------------------------------------------------------
  // Internal: JSON-RPC transport
  // -------------------------------------------------------------------------

  private sendRequest(
    method: string,
    params: unknown,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.agentFailure || !this.running || !this.process?.stdin?.writable) {
        reject(this.agentFailure ?? new KiroACPConnectionError("Client is not running"))
        return
      }

      // Recheck before each request because Kiro's watcher can run between checks.
      if (engineFor(this).scopedTools && ["session/new", "session/load", "session/prompt"].includes(method)) {
        try {
          if (!this.privateSessionDirectory) throw new Error("Private session cwd is missing")
          this.privateSessionDirectory.verify()
        } catch (error) {
          reject(
            this.failAgent(`Private session cwd verification failed before ${method}: ${(error as Error).message}`)
          )
          return
        }
      }
      if (
        !engineFor(this).scopedTools &&
        this.options.agent &&
        ["session/new", "session/load", "session/prompt"].includes(method)
      ) {
        try {
          if (!this.privateAgent) throw new Error("Private agent directory is missing")
          this.privateAgent.verify()
        } catch (error) {
          reject(
            this.failAgent(`Private agent profile verification failed before ${method}: ${(error as Error).message}`)
          )
          return
        }
        try {
          if (!this.privateSessionDirectory) throw new Error("Private session cwd is missing")
          this.privateSessionDirectory.verify()
        } catch (error) {
          reject(
            this.failAgent(`Private session cwd verification failed before ${method}: ${(error as Error).message}`)
          )
          return
        }
      }

      const id = this.nextId++
      const request: JsonRpcRequest = { jsonrpc: "2.0", id, method, params }
      const sessionId = (params as { sessionId?: string })?.sessionId
      if (method === "session/prompt" && sessionId) consumeLostPrompt(this, sessionId)

      const timer = timeoutMs > 0
        ? setTimeout(() => {
          this.pending.delete(id)
          if (method === "session/prompt") {
            const sid = (params as Record<string, unknown>)?.sessionId as string | undefined
            if (sid) {
              this.sendNotification("session/cancel", { sessionId: sid })
            }
          }
          // On initialize/session/new timeout, check if auth expired (kiro-cli hangs silently when not authenticated)
          if (method === "initialize" || method === "session/new") {
            /**
             * Read whoami status before rejecting with a logout error. Only a
             * definitive installed, logged-out result permits the marker;
             * all other results fall through to the generic timeout with stderr.
             */
            const auth = verifyStartedAuth(this, this.options.cwd, this.options.env)
            if (auth?.installed && !auth.authenticated && !auth.inconclusive) {
              reject(new KiroACPError(NOT_LOGGED_IN_MESSAGE, -1, { reason: KIRO_NOT_LOGGED_IN_REASON }))
              return
            }
          }
          const timeout = this.createTimeoutError(method, timeoutMs)
          this.requestTimeouts.add(timeout)
          reject(timeout)
        }, timeoutMs)
        : null

      this.pending.set(id, { resolve, reject, method, timer, sessionId })

      const line = JSON.stringify(request) + "\n"
      this.process!.stdin!.write(line)
    })
  }

  private failInputTransport(error: KiroACPConnectionError): void {
    processFailed(this, true, this.pendingPrompts())
    this.endedToolsFiles ??= this.currentToolsFiles()
    this.running = false
    this.v3StartupReady = false
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer ?? undefined)
      pending.reject(error)
    }
    this.pending.clear()
    this.v3Sessions.clear()
    this.process?.stdin?.destroy()
    this.process?.kill("SIGKILL")
    void this.ipcServer?.stop().catch(() => {})
  }

  private sendNotification(method: string, params: unknown): void {
    if (method === "session/cancel" && isRecord(params) && typeof params.sessionId === "string")
      this.cancelSessionCalls(params.sessionId)
    if (!this.running || !this.process?.stdin?.writable) return

    const notification: JsonRpcNotification = { jsonrpc: "2.0", method, params }
    const line = JSON.stringify(notification) + "\n"
    this.process!.stdin!.write(line)
  }

  private sendResponse(id: number, result: unknown): void {
    if (!this.running || !this.process?.stdin?.writable) return

    const response = { jsonrpc: "2.0", id, result }
    const line = JSON.stringify(response) + "\n"
    this.process!.stdin!.write(line)
  }

  // -------------------------------------------------------------------------
  // Internal: message dispatch
  // -------------------------------------------------------------------------

  private invalidFrameCount = 0
  private readonly reportedCallbacks = new Set<string>()

  private handleLine(line: string): void {
    const trimmed = line.trim()
    if (!trimmed) return

    let msg: JsonRpcMessage
    try {
      msg = JSON.parse(trimmed) as JsonRpcMessage
    } catch {
      this.invalidFrameCount++
      const debugFile = process.env.KIRO_ACP_DEBUG_FILE
      if (debugFile)
        try {
          appendFileSync(
            debugFile,
            JSON.stringify({
              event: "acp-invalid-json",
              count: this.invalidFrameCount,
              bytes: Buffer.byteLength(trimmed)
            }) + "\n"
          )
        } catch {}
      return
    }

    if (engineFor(this).scopedTools && !isRecord(msg)) return

    try {
      const hasId = "id" in msg && msg.id !== undefined
      const hasMethod = "method" in msg && typeof (msg as { method?: unknown }).method === "string"
      if (hasId && !hasMethod) this.handleResponse(msg as JsonRpcResponse)
      else if (hasId && hasMethod) this.handleServerRequest(msg as JsonRpcServerRequest)
      else if (hasMethod) this.handleNotification(msg as JsonRpcNotification)
    } catch (error) {
      if (!engineFor(this).scopedTools) throw error
      const notification = msg as JsonRpcNotification
      const params = notification.params
      if (!isRecord(params) || typeof params.sessionId !== "string" || !this.v3Sessions.get(params.sessionId)) return
      const security = engineFor(this).sessionEvent?.(notification.method, params)
      if (security || notification.method === "_kiro/mcp/status")
        this.invalidateSession(params.sessionId, "malformed-notification")
    }
  }

  /** Log nothing from the error because it can repeat model output.
   * @internal */
  callHost(name: string, run: () => void): void {
    try { run() } catch {
      if (this.reportedCallbacks.has(name)) return
      this.reportedCallbacks.add(name)
      console.warn(`Kiro ${name} callback failed; later failures are not reported.`)
    }
  }

  private handleResponse(msg: JsonRpcResponse): void {
    const pending = this.pending.get(msg.id)
    if (!pending || this.closingSessions && pending.method !== "session/close") return

    clearTimeout(pending.timer ?? undefined)
    this.pending.delete(msg.id)

    if (msg.error) {
      msg.error = maskApiKey(msg.error, startedApiKey(this))
      let errorMessage = typeof msg.error.message === "string" && msg.error.message
        ? msg.error.message : `JSON-RPC error (code: ${msg.error.code ?? "unknown"})`
      // -32603 is the generic JSON-RPC "Internal error"; the real cause is in
      // kiro-cli's stderr, which is otherwise only surfaced on timeouts/exits.
      // formatRecentStderr() returns "" when the buffer is empty and never throws.
      if (msg.error.code === -32603) {
        errorMessage += this.formatRecentStderr()
      }
      const loggedOut = msg.error.code === -32000 && containsNotLoggedInPhrase(errorMessage) &&
        ["initialize", "session/new", "session/prompt"].includes(pending.method)
      const data = loggedOut
        ? {
            ...(typeof msg.error.data === "object" && msg.error.data !== null ? msg.error.data : {}),
            reason: KIRO_NOT_LOGGED_IN_REASON
          }
        : msg.error.data
      const error = new KiroACPError(errorMessage, msg.error.code, data)
      const message =
        typeof msg.error.message === "string" &&
          msg.error.message.length <= 4096 &&
          Buffer.byteLength(msg.error.message) <= 4096
          ? msg.error.message
          : undefined
      if (this.process)
        this.rpcFailures.set(error, { method: pending.method, process: new WeakRef(this.process), message })
      pending.reject(error)
    } else {
      if (["session/new", "session/load"].includes(pending.method) && !engineFor(this).scopedTools) {
        // Known from here on, so a mode change in the same read is checked too.
        const id = (msg.result as ACPSession | null)?.sessionId ?? pending.sessionId
        if (typeof id === "string" && !this.sessionMcpEntries.has(id)) this.sessionMcpEntries.set(id, [])
      }
      pending.resolve(msg.result)
    }
  }

  // Check response provenance before classification so only this child's matching RPC can refuse.
  private isStartupRPCFailure(error: unknown, method: string): error is KiroACPError {
    const proof = error instanceof KiroACPError ? this.rpcFailures.get(error) : undefined
    return proof !== undefined && proof.method === method && this.process !== null &&
      proof.process.deref() === this.process
  }

  private handleServerRequest(msg: JsonRpcServerRequest): void {
    switch (msg.method) {
      case "session/request_permission":
        this.handlePermissionRequest(msg.id, msg.params as PermissionRequest)
        break
      default:
        if (engineFor(this).scopedTools) {
          if (this.running && this.process?.stdin?.writable) this.process.stdin.write(JSON.stringify({
            jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" },
          }) + "\n")
        } else this.sendResponse(msg.id, null)
        break
    }
  }

  private handlePermissionRequest(id: number, request: PermissionRequest): void {
    if (engineFor(this).scopedTools) {
      this.handleV3PermissionRequest(id, request)
      return
    }
    // Match CLI identity to the recorded session binding before handler dispatch.
    // Only an offered allow_once approves that bridge; a missing option cancels.
    const serverName = engineFor(this).permissionServerName(request)
    if (
      typeof request?.sessionId === "string" &&
      typeof serverName === "string" &&
      this.sessionMcpEntries.get(request.sessionId)?.some((entry) => entry.name === serverName)
    ) {
      this.sendResponse(id, ACPClient.selectPermissionDecision(request, "allow_once"))
      return
    }

    if (this.options.onPermission) {
      let decision: PermissionDecision = { outcome: { outcome: "cancelled" } }
      this.callHost("onPermission", () => { decision = this.options.onPermission!(request) })
      this.sendResponse(id, decision)
    } else {
      const desiredKind = this.options.agent ? "reject_once" : "allow_once"
      this.sendResponse(id, ACPClient.selectPermissionDecision(request, desiredKind))
    }
  }

  private handleV3PermissionRequest(id: number, request: unknown): void {
    const cancelled: PermissionDecision = { outcome: { outcome: "cancelled" } }
    if (
      !isRecord(request) ||
      !isRecord(request.toolCall) ||
      typeof request.toolCall.toolCallId !== "string" ||
      !request.toolCall.toolCallId ||
      !Array.isArray(request.options)) {
      this.sendResponse(id, cancelled)
      return
    }
    const options: PermissionOption[] = [], ids = new Set<string>()
    for (const option of request.options) {
      if (
        !isRecord(option) ||
        (option.optionId !== undefined && (typeof option.optionId !== "string" || !option.optionId)) ||
        (option.id !== undefined && (typeof option.id !== "string" || !option.id)) ||
        (option.kind !== undefined && (typeof option.kind !== "string" || !option.kind)) ||
        (option.optionId !== undefined && option.id !== undefined && option.optionId !== option.id)) {
        this.sendResponse(id, cancelled)
        return
      }
      const optionId = option.optionId ?? option.id
      if (typeof optionId !== "string" || !optionId || ids.has(optionId)) { this.sendResponse(id, cancelled); return }
      ids.add(optionId)
      options.push({ optionId, ...(typeof option.kind === "string" ? { kind: option.kind } : {}) })
    }
    const allowed = engineFor(this).permissionOptionAllowed
    if (!allowed) { this.sendResponse(id, cancelled); return }
    const deny = ACPClient.selectPermissionDecision({ options }, "reject_once", allowed)
    const accept = ACPClient.selectPermissionDecision({ options }, "allow_once", allowed)
    const sessionId = typeof request.sessionId === "string" ? request.sessionId : ""
    const serverName = engineFor(this).permissionServerName(request as unknown as PermissionRequest)
    const generation = this.getSessionGeneration(sessionId)
    const meta = isRecord(request._meta) && isRecord(request._meta.kiro) ? request._meta.kiro : undefined
    const question = meta && ("userInputReason" in meta || meta.toolId === "user_input")
    const bound =
      typeof serverName === "string" &&
      this.sessionMcpEntries.get(sessionId)?.some(server => server.name === serverName)
    if (!question && sessionId && this.v3Sessions.isReady(sessionId) && !bound) {
      this.sendResponse(id, deny)
      this.invalidateSession(sessionId, "foreign-permission")
      return
    }
    // Recheck readiness and bridge identity around policy dispatch so uncertainty never approves.
    const own = () =>
      !question &&
      typeof serverName === "string" &&
      !!sessionId &&
      this.sessionUsable(sessionId, "approve") &&
      generation !== undefined && this.getSessionGeneration(sessionId) === generation &&
      this.sessionMcpEntries.get(sessionId)?.some(server => server.name === serverName)
    if (!own() || accept.outcome.outcome !== "selected") { this.sendResponse(id, deny); return }
    let decision = accept
    if (this.options.onPermission) {
      decision = cancelled
      this.callHost("onPermission", () => {
        const policy = this.options.onPermission!(request as unknown as PermissionRequest)
        const outcome = isRecord(policy) && isRecord(policy.outcome) ? policy.outcome : undefined
        const option = outcome?.outcome === "selected" && typeof outcome.optionId === "string"
          ? options.find(option => option.optionId === outcome.optionId) : undefined
        if (option && allowed(option)) decision = { outcome: { outcome: "selected", optionId: option.optionId! } }
      })
    }
    this.sendResponse(id, own() ? decision : deny)
  }

  // ACP replies must select an offered option; an unavailable choice is cancelled.
  private static selectPermissionDecision(
    request: unknown,
    desiredKind: "allow_once" | "reject_once",
    allowed?: (option: PermissionOption) => boolean,
  ): PermissionDecision {
    if (typeof request === "object" && request !== null && !Array.isArray(request)) {
      const options = (request as { options?: unknown }).options
      if (Array.isArray(options)) {
        for (const option of options) {
          if (typeof option !== "object" || option === null || Array.isArray(option)) continue
          const optionId = option.optionId ?? option.id
          if (typeof optionId !== "string") continue
          const kind = option.kind !== undefined ? option.kind : optionId
          if (kind === desiredKind && (!allowed || allowed(option))) {
            return { outcome: { outcome: "selected", optionId } }
          }
        }
      }
    }
    return { outcome: { outcome: "cancelled" } }
  }

  private tellExtension(method: string, params: Record<string, unknown>): void {
    this.callHost("onExtension", () => this.options.onExtension?.(method, maskApiKey(params, startedApiKey(this))))
  }

  private handleNotification(msg: JsonRpcNotification): void {
    // Only the closes of a stop are still of interest; their side effects must not retire a session.
    if (this.closingSessions) return
    const params = (msg.params ?? {}) as Record<string, unknown>
    if (engineFor(this).scopedTools && !isRecord(params)) return
    this.compatibilityObserver?.(msg.method, params)
    if (engineFor(this).scopedTools) {
      const sessionId = typeof params.sessionId === "string" && params.sessionId ? params.sessionId : undefined
      if (!sessionId) {
        this.tellExtension(msg.method, params)
        this.reportStall(msg.method, params)
        return
      }
      const event = engineFor(this).sessionEvent?.(msg.method, params)
      const entry = this.v3Sessions.get(sessionId)
      if (!entry) {
        if (event) this.v3Sessions.observe(sessionId, event)
        return
      }
      if (entry.status.kind === "failed" || entry.status.kind === "closing") return
      const update = isRecord(params.update) ? params.update : undefined
      const meta = update && isRecord(update._meta) && isRecord(update._meta.kiro) ? update._meta.kiro : undefined
      if (["_kiro/policy/changed", "_kiro/sessions/changed", "_kiro/display_error"].includes(msg.method) ||
        (update?.sessionUpdate === "session_info_update" && meta?.kind === "display_error")) {
        this.tellExtension(msg.method, params)
        return
      }
      if (msg.method === "_kiro/mcp/status") {
        const names = new Set((this.sessionMcpEntries.get(sessionId) ?? []).map(server => server.name))
        if (!Array.isArray(params.servers)) {
          this.invalidateSession(sessionId, "malformed-bridge-status")
          return
        }
        const own = params.servers.filter(
          server => isRecord(server) && typeof server.name === "string" && names.has(server.name)
        )
        if (own.some(server => typeof server.status !== "string"))
          this.invalidateSession(sessionId, "malformed-bridge-status")
        else if (own.some(server => ["failed", "disconnected", "error", "stopped", "disabled"].includes(server.status)))
          this.invalidateSession(sessionId, "bridge-status-failed")
        else if (own.some(server => !["connected", "connecting"].includes(server.status)))
          this.invalidateSession(sessionId, "malformed-bridge-status")
        else this.tellExtension(msg.method, { ...params, servers: own })
        return
      }
      if (event) {
        const cause = this.v3Sessions.observe(sessionId, event)
        if (cause) { this.invalidateSession(sessionId, cause); return }
        if (event.kind === "tools") this.publishSessionTools(sessionId)
      }
    }

    switch (msg.method) {
      case "_kiro.dev/agent/not_found":
        if (!engineFor(this).scopedTools && this.options.agent)
          this.failAgent(
            `kiro-cli ${this.kiroVersion} could not find the private agent "${this.agentName}". Refusing to use a fallback agent. ${PRIVATE_AGENT_UPDATE_HINT}`
          )
        break
      case "session/update":
        this.handleSessionUpdate(params)
        break

      case "_kiro.dev/metadata":
        if (!engineFor(this).scopedTools) this.handleMetadata(params)
        break

      case "_kiro.dev/session/update":
        this.handleSessionUpdate(params)
        break

      case "_kiro.dev/compaction/status":
      case "_kiro.dev/clear/status":
        this.handleHistoryStatus(msg.method, params)
        this.tellExtension(msg.method, params)
        break

      case "_kiro.dev/commands/available": {
        if (engineFor(this).scopedTools) break
        const tools = (Array.isArray(params.tools) ? params.tools : []) as AvailableTool[]
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined
        this.availableTools = tools
        if (sessionId) this.sessionTools.set(sessionId, tools)
        for (const listener of this.toolsReadyListeners) {
          this.callHost("tools listener", () => listener(tools, sessionId))
        }
        break
      }

      default:
        this.tellExtension(msg.method, params)
        this.reportStall(msg.method, params, params.sessionId as string | undefined)
        break
    }
  }

  // Without a session id, only a turn that alone can have caused the message gets it.
  // A session with an outstanding host call has no model request running.
  private reportStall(method: string, params: Record<string, unknown>, sessionId?: string): void {
    const update = engineFor(this).stallUpdate?.(method, params)
    if (!update) return
    if (!sessionId) {
      const waiting = [...this.promptTokens.keys()].filter(id => {
        const path = this.sessionBridgePaths.get(id)
        return !path || !this.ipcServer?.hasPendingLane?.(path)
      })
      const closing = [...this.pending.values()].some(request => request.method === "session/close")
      if (waiting.length !== 1 || this.compactingSessions.size || closing) return
      sessionId = waiting[0]!
    }
    const callback = this.promptCallbacks.get(sessionId)
    if (callback) this.callHost("prompt onUpdate", () => callback(update))
  }

  /**
   * Match kiro-cli 2.28.0's completion shape (see the acp-client test fixtures).
   * Read status before invalidating: compaction requires
   * status.type === "completed" (or the defensive string form). A bare clear
   * notification is completion on kiro-cli 2.28.0; with status present it must
   * likewise be completed. Progress, unknown and failure values disable this
   * signal, never guessing completion. A missing/invalid id fails toward an
   * all-session resend via the client epoch. Extension forwarding still runs.
   */
  private handleHistoryStatus(method: string, params: Record<string, unknown>): void {
    const status = params.status
    const type = typeof status === "string" ? status :
      typeof status === "object" && status !== null ? (status as { type?: unknown }).type : undefined
    const bareClear = method === "_kiro.dev/clear/status" && !("status" in params)
    if (bareClear || type === "completed") {
      this.invalidateInstructions(typeof params.sessionId === "string" ? params.sessionId : undefined)
    }
  }

  private handleSessionUpdate(params: Record<string, unknown>): void {
    const sessionId = params.sessionId as string | undefined
    const update = params.update as SessionUpdate | undefined

    if (!update) return
    // A load replays earlier prompts, also those from before a compaction, before its session is ready.
    const loading = this.v3Sessions.get(sessionId ?? "")?.status.kind === "loading"
    if (loading && update.sessionUpdate === "user_message_chunk") this.countMedia(sessionId!, update.content)
    const media = this.sessionMedia.get(sessionId ?? "")
    if (media && dropsMedia(update, loading)) Object.assign(media, { pdfChars: 0, imageChars: 0 })
    if (engineFor(this).scopedTools && (!sessionId || !this.outputUsable(sessionId))) return
    if (
      !engineFor(this).scopedTools && this.options.agent && sessionId && this.sessionMcpEntries.has(sessionId) &&
      update.sessionUpdate === "current_mode_update" &&
      typeof update.currentModeId === "string" && update.currentModeId !== this.agentName
    ) {
      this.failAgent(
        `kiro-cli ${this.kiroVersion} switched away from the private agent "${this.agentName}". Refusing to continue.`
      )
      return
    }
    // Check scoped telemetry before callbacks so inactive or replayed turns cannot add credits.
    if (sessionId) {
      const event = engineFor(this).usageEvent?.(update)
      if (event?.kind === "usage" && event.metering) this.sessionUsage.set(sessionId, event.metering)
      else if (event?.kind === "context") {
        this.instructionDelivery.recordUsage(sessionId, event.percentage)
        this.metadata.set(sessionId, {
          ...this.metadata.get(sessionId),
          sessionId,
          contextUsagePercentage: event.percentage,
          ...(event.contextWindow ? { contextWindow: event.contextWindow } : {}),
        })
      } else if (event?.kind === "turn" && !event.replay && this.promptTokens.has(sessionId)) {
        this.metadata.set(sessionId, { ...this.metadata.get(sessionId), sessionId, ...event.metadata })
      }
    }
    if (
      engineFor(this).scopedTools &&
      sessionId &&
      update.sessionUpdate === "tool_call_update" &&
      typeof update.toolCallId === "string"
    ) {
      const kiro = isRecord(update._meta) && isRecord(update._meta.kiro) ? update._meta.kiro : undefined
      const malformed =
        update._meta !== undefined &&
        (!isRecord(update._meta) || ("kiro" in update._meta && !isRecord(update._meta.kiro)))
      const identity = { present: malformed || !!kiro && "serverName" in kiro, value: kiro?.serverName }
      const router = this.ipcServer?.getLaneRouter()
      const callId = router?.getOwnedHostCallId(sessionId, update.toolCallId, identity)
      if (callId && update.status === "failed") {
        // Check owned pending calls before reasons so only exact cancellation retires that call.
        const reason = kiro?.failureReason
        const failureReason =
          typeof reason === "string" && reason.length <= 32 && Buffer.byteLength(reason) <= 32 ? reason : undefined
        if (failureReason === "cancelled") this.ipcServer?.cancelToolCall(callId)
        else this.ipcServer?.resolveToolResult({ callId, result: "Kiro reported tool failure", isError: true })
      }
      // A failed call that never reached the host must not be matched with a later one.
      if (callId ? update.status === "failed" || update.status === "completed" : update.status === "failed" &&
        (!identity.present || router?.hasToolCall(sessionId, update.toolCallId, identity.value as string))
      )
        router?.forgetToolCall(sessionId, update.toolCallId)
    }
    if (engineFor(this).isInternalToolCall?.(update)) return

    const injected = steeringInjectedContent(update)
    if (sessionId && injected !== undefined) {
      for (const listener of this.steeringListeners)
        this.callHost("onSteeringInjected", () => listener(sessionId, injected))
    }

    /**
     * Kiro's summarization completion (`_meta.kiro.kind`) is read from the update,
     * not a top-level kind. Read before callbacks can open/settle deliveries. Missing
     * or other kinds disable the signal; completion without an id invalidates
     * all sessions conservatively. Both session-update channels use this path.
     */
    const meta = update._meta as { kiro?: { kind?: unknown } } | undefined
    if (update.sessionUpdate === "session_info_update" && meta?.kiro?.kind === "summarization_completed") {
      this.invalidateInstructions(typeof params.sessionId === "string" ? params.sessionId : undefined)
    }

    if (sessionId) {
      const callback = this.promptCallbacks.get(sessionId)
      if (callback) this.callHost("prompt onUpdate", () => callback(update))
    }

    if (sessionId) {
      this.callHost("onUpdate", () => this.options.onUpdate?.(sessionId, update))
    }
  }

  private handleMetadata(params: Record<string, unknown>): void {
    const sessionId = params.sessionId as string | undefined
    if (!sessionId) return

    this.instructionDelivery.recordUsage(sessionId, params.contextUsagePercentage as number | undefined)
    // A missing or invalid window keeps the last valid one.
    this.metadata.set(sessionId, {
      sessionId,
      contextUsagePercentage: params.contextUsagePercentage as number | undefined,
      contextWindow:
        typeof params.contextWindow === "number" &&
          Number.isSafeInteger(params.contextWindow) &&
          params.contextWindow > 0
          ? params.contextWindow
          : this.metadata.get(sessionId)?.contextWindow,
      meteringUsage: params.meteringUsage as SessionMetadata["meteringUsage"],
      turnDurationMs: params.turnDurationMs as number | undefined,
    })
    // Other metadata tells only the context; the report that ends a prompt has a duration, credits or both.
    if (typeof params.turnDurationMs !== "number" && !Array.isArray(params.meteringUsage)) return
    const reports = this.promptReports.get(sessionId) ?? []
    this.promptReports.set(sessionId, [...reports, params.meteringUsage as SessionMetadata["meteringUsage"]])
  }
}

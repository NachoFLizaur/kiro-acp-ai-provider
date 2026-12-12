// Keep spawn replaceable on the module object in tests.
import * as childProcess from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { createInterface, type Interface as ReadlineInterface } from "node:readline"
import { createHash, randomBytes } from "node:crypto"
import { fileURLToPath } from "node:url"
import { dirname, join, isAbsolute, resolve } from "node:path"
import { existsSync, lstatSync, mkdirSync, chmodSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { getXdgDataHome } from "./session-storage"
import { getMcpServerName, mcpServerEntry, writeAgentConfig, writeV3AgentConfig, removeAgentConfig } from "./agent-config"
import { v2Engine, v3Engine, bindEngine, KiroModeError, KiroSessionRestoreError, KiroBridgeError, type KiroEngine } from "./kiro-engine"
import { createIPCServer, type IPCServer } from "./ipc-server"
import { deriveToolTimeLimits, type ToolTimeLimits } from "./tool-time-limit"
import type { LaneRouter } from "./lane-router"
import type { KiroEffort } from "./kiro-effort"
import { verifyAuth } from "./kiro-auth"
import { MCP_BRIDGE_SOURCE } from "./mcp-bridge-source"
import { consumeLostPrompt, forgetLostPrompts, hasLostProcess, processFailed } from "./client-failure"
import { observeEnvironment } from "./client-environment"
import { InstructionDeliveryLedger, type InstructionDeliveryToken } from "./delivery-ledger"
import { KiroACPError, KiroACPConnectionError, KIRO_SESSION_CLOSED_REASON } from "./acp-errors"
export { KiroACPError, KiroACPConnectionError, KIRO_MODE_REASON, KIRO_SESSION_RESTORE_REASON, KIRO_BRIDGE_REASON, KIRO_SESSION_CLOSED_REASON } from "./acp-errors"

function appendDebugRecord(record: Record<string, unknown>): void {
  const path = process.env.KIRO_ACP_DEBUG_FILE
  if (!path) return
  try { writeFileSync(path, JSON.stringify(record) + "\n", { flag: "a" }) } catch {}
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ContentBlock {
  type: "text" | "image"
  text?: string
  data?: string
  mimeType?: string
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

/** Runtime selector values and metadata supplied by Kiro. @since 3.4.0 */
export interface SessionConfigOption {
  id: string
  currentValue: string
  options: Array<{
    value: string
    name?: string
    description?: string
    _meta?: { kiro?: { hasEffort?: boolean; effortLevels?: string[]; defaultEffortLevel?: string } }
  }>
}

export interface SessionUpdate {
  sessionUpdate: string
  [key: string]: unknown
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
  agentInfo: { name: string; version: string }
  agentCapabilities: Record<string, unknown>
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
  /** Context window inferred from v3 context breakdowns. @since 3.4.0 */
  contextWindow?: number
  sessionId: string
  contextUsagePercentage?: number
  meteringUsage?: Array<{ unit: string; unitPlural: string; value: number }>
  turnDurationMs?: number
}

export interface ACPClientOptions {
  cwd: string
  /** ACP engine, defaulting to v2. @since 3.4.0 */
  engine?: "v2" | "v3"
  agent?: string
  /** Ignored on v3; bridge calls still require one-time permission. @since 3.4.0 */
  trustAllTools?: boolean
  env?: Record<string, string>
  agentPrompt?: string
  /** Bypassed for own-bridge requests, which allow once if offered, otherwise cancel. */
  onPermission?: (request: PermissionRequest) => PermissionDecision
  onUpdate?: (sessionId: string, update: SessionUpdate) => void
  onExtension?: (method: string, params: Record<string, unknown>) => void
  clientInfo?: { name: string; version: string; title?: string }
  /** Time limit for one tool call, in minutes (default: 45). */
  mcpTimeout?: number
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
}

// ---------------------------------------------------------------------------
// ACPClient
// ---------------------------------------------------------------------------

const DEFAULT_REQUEST_TIMEOUT_MS = 300_000 // 5 minutes (prompts can be long)
const V3_CONFIG_WAIT_MS = 2000
const INITIALIZE_TIMEOUT_MS = 30_000
const STOP_TIMEOUT_MS = 10_000
const PROCESS_CLOSE_TIMEOUT_MS = 1_000

/** One stdio MCP server entry in a `session/new` / `session/load` request. */
export interface AcpStdioMcpServer {
  name: string
  command: string
  args: string[]
  env: Array<{ name: string; value: string }>
}

interface SessionLifecycleObserver {
  replaced(previous: string, replacement: string): void
  forgotten(sessionId: string): void
  stopped(): void
}

export class ACPClient {
  private readonly options: ACPClientOptions
  private readonly engine: KiroEngine
  private logDirectory?: string
  private supportsClose = false
  private readonly ownedSessions = new Set<string>()
  private readonly limits: ToolTimeLimits
  private process: ChildProcess | null = null
  private processClosed: Promise<void> = Promise.resolve()
  private readline: ReadlineInterface | null = null
  private readlineClosed = true
  private nextId = 0
  private readonly pending = new Map<number, PendingRequest>()
  private readonly metadata = new Map<string, SessionMetadata>()
  private readonly modeErrors = new Map<string, KiroModeError>()
  private readonly restoreFailures = new Map<string, KiroSessionRestoreError>()
  private readonly modeConfirmationFailures = new WeakSet<object>()
  private readonly bridgeErrors = new Map<string, KiroBridgeError>()
  private readonly modeRestorations = new Map<string, { modeId?: unknown; previousError?: KiroModeError; previousRestore?: KiroSessionRestoreError; failed?: boolean }>()
  private readonly loadedSessions = new Set<string>()
  private readonly closingSessions = new Set<string>()
  private readonly sessions = new Map<string, ACPSession>()
  private newSessionNotifications: JsonRpcNotification[] = []
  private newSessionNotificationOverflow = false
  private readonly newSessionCreations = new Set<symbol>()
  private readonly newSessionRegistrations = new Map<string, symbol>()
  private readonly configUpdates = new Map<string, SessionConfigOption[]>()
  private readonly configListeners = new Map<string, Set<() => void>>()
  private readonly sessionUsage = new Map<string, SessionMetadata["meteringUsage"]>()
  private readonly loadingSessions = new Set<string>()
  private readonly instructionDelivery = new InstructionDeliveryLedger()
  private readonly promptCallbacks = new Map<string, (update: SessionUpdate) => void>()
  private readonly promptTokens = new Map<string, symbol>()
  private running = false
  startedToolless = false
  private stderrBuffer = ""
  private toolsFilePath: string | null = null
  private ipcServer: IPCServer | null = null
  private ipcPort: number | null = null
  private availableTools: AvailableTool[] = []
  private readonly sessionTools = new Map<string, AvailableTool[]>()
  private readonly sessionToolTags = new Map<string, unknown[]>()
  private toolsReadyListeners = new Set<(tools: AvailableTool[], sessionId?: string) => void>()
  private steeringListeners = new Set<(sessionId: string, text: string) => void>()

  /**
   * Per-instance unique ID for tools file isolation. Without this, concurrent
   * clients sharing the same cwd would clobber each other's tool definitions.
   */
  private readonly instanceId = randomBytes(4).toString("hex")

  /**
   * The unique agent name including the instanceId suffix. Used as the `name`
   * field inside the agent config JSON so that kiro-cli doesn't confuse
   * sessions from different instances sharing the same working directory.
   */
  private get uniqueAgentName(): string {
    const sanitizedAgent = this.options.agent!.replace(/[^a-zA-Z0-9_-]/g, "_")
    return `${sanitizedAgent}-${this.instanceId}`
  }

  private resolvedBridgePath?: string
  private extractedBridgeDirectory?: string

  private readonly sessionToolsFiles = new Set<string>()

  /**
   * Path of the agent config file this client last wrote, or null when none
   * exists on disk. Set by every writeAgentConfig call and cleared by stop()
   * after deletion, so a second stop() has nothing left to remove.
   */
  private agentConfigPath: string | null = null
  private agentConfigHash: string | undefined

  private sessionMcpEntries = new Map<string, AcpStdioMcpServer[]>()
  private readonly sessionBridgePaths = new Map<string, string>()
  private readonly sessionObservers = new Set<WeakRef<SessionLifecycleObserver>>()

  private mcpEntriesForToolsFile(toolsFilePath: string): AcpStdioMcpServer[] {
    if (!this.options.agent) return []
    const entry = mcpServerEntry({
      mcpBridgePath: this.resolveBridgePath(),
      toolsFilePath,
      cwd: this.options.cwd,
      timeoutMs: this.limits.bridgeMs,
    })
    return [{ name: getMcpServerName(this.uniqueAgentName, toolsFilePath), command: entry.command, args: entry.args, env: [] }]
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

  constructor(options: ACPClientOptions) {
    if (options.engine !== undefined && options.engine !== "v2" && options.engine !== "v3") throw new TypeError("Engine must be v2 or v3")
    this.options = options
    observeEnvironment(this, () => this.options.env)
    this.engine = options.engine === "v3" ? v3Engine : v2Engine
    bindEngine(this, this.engine)
    this.limits = deriveToolTimeLimits(options.mcpTimeout)
  }

  get toolTimeLimits(): Readonly<ToolTimeLimits> {
    return this.limits
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  async start(toolsFilePath?: string): Promise<InitializeResult> {
    if (this.running) throw new KiroACPConnectionError("Client is already running")
    if (hasLostProcess(this)) await this.ipcServer?.stop()
    if (this.engine.id === "v3" && this.ipcServer) {
      const toolless = this.startedToolless
      await this.releaseResources()
      this.startedToolless = toolless
    }
    try {
      return await this.startProcess(toolsFilePath, true)
    } catch (error) {
      if (this.engine.id === "v3") {
        await this.stopTransport()
        throw error
      }
      if (this.engine.id !== "v2" || !(error instanceof KiroACPConnectionError) ||
        !error.message.includes("Process exited (code=2, signal=null) while waiting for initialize")) throw error
      // Read rejection stderr only after close; a missing close refuses retry after one second.
      const closed = await new Promise<boolean>(resolve => {
        const timer = setTimeout(() => resolve(false), PROCESS_CLOSE_TIMEOUT_MS)
        void this.processClosed.then(() => { clearTimeout(timer); resolve(true) })
      })
      if (!closed || !/unexpected argument ['"]--agent-engine['"]/.test(this.stderrBuffer)) throw error
      this.readline?.close()
      this.readline = null
      this.process = null
      await this.ipcServer?.stop()
      this.ipcServer = null
      this.ipcPort = null
      return this.startProcess(toolsFilePath, false)
    }
  }

  private async startProcess(toolsFilePath: string | undefined, pinEngine: boolean): Promise<InitializeResult> {
    this.stderrBuffer = ""

    // Validate cwd is an absolute path to an existing directory
    const cwd = this.options.cwd
    if (!isAbsolute(cwd)) {
      throw new KiroACPError(`cwd must be absolute: ${cwd}`, -1)
    }
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
      throw new KiroACPError(`cwd is not a directory: ${cwd}`, -1)
    }

    // IPC server must start BEFORE setupAgentConfig so we have the port
    this.ipcServer = createIPCServer({ callMs: this.limits.callMs })
    this.ipcPort = await this.ipcServer.start()
    if (this.engine.scopedTools) this.ipcServer.onLaneDisconnect?.((path, generation) => {
      for (const [sessionId, owned] of this.sessionBridgePaths) {
        if (owned !== path) continue
        if (generation !== undefined) {
          // Read the current file before failing a reusable path; stale generations cannot poison a newer turn.
          // Missing proof fails closed; v2 does not install this observer.
          try {
            const current = JSON.parse(readFileSync(path, "utf8")).laneGeneration
            if (typeof current === "string" && current !== generation) continue
          } catch {}
        }
        this.failBridge(sessionId)
      }
    })

    if (this.options.agent) {
      this.setupAgentConfig(toolsFilePath)
    }

    // On win32 a bare spawn of "kiro-cli" does not resolve kiro-cli.exe via
    // PATHEXT and uses no shell, so it can fail with ENOENT. shell:true on
    // Windows resolves the .exe; elsewhere it is a no-op default.
    const isWin = process.platform === "win32"

    const args = this.engine.launchArgs(this.options, this.getAgentName(), pinEngine)

    // Every spawn changes delivery proof, including recovery that preserves crash markers.
    // Cleanup alone does not establish proof for the replacement transport.
    this.instructionDelivery.advanceGeneration()
    this.process = childProcess.spawn("kiro-cli", args, {
      cwd: this.options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...this.options.env },
      shell: isWin, // resolve kiro-cli.exe / PATHEXT on Windows
      windowsHide: true, // no empty console window when the host has none (OpenCode 2 service)
    })
    this.processClosed = new Promise(resolve => { this.process!.once("close", () => resolve()) })

    this.running = true

    this.process.stderr?.on("data", (chunk: Buffer) => {
      this.stderrBuffer += chunk.toString()
      if (this.stderrBuffer.length > 4096) {
        this.stderrBuffer = this.stderrBuffer.slice(-4096)
      }
    })

    // Must wait for readline to finish processing buffered lines before
    // rejecting pending requests — the process can write a valid response
    // to stdout and then exit.
    this.process.on("exit", (code, signal) => {
      const unexpected = this.running
      if (unexpected) processFailed(this, true)
      this.running = false

      const rejectPending = () => {
        if (unexpected) processFailed(this, true, [...this.pending.values()].flatMap(request => request.method === "session/prompt" && request.sessionId ? [request.sessionId] : []))
        for (const [id, pending] of this.pending) {
          const detail = (pending.method === "initialize" || pending.method === "session/new") ? this.formatRecentStderr() : ""
          pending.reject(
            new KiroACPConnectionError(
              `Process exited (code=${code}, signal=${signal}) while waiting for ${pending.method}${detail}`,
            ),
          )
          clearTimeout(pending.timer ?? undefined)
          this.pending.delete(id)
        }
      }

      if (this.readline && !this.readlineClosed) {
        this.readline.once("close", rejectPending)
      } else {
        rejectPending()
      }
    })

    this.process.on("error", (err) => {
      processFailed(this, true, [...this.pending.values()].flatMap(request => request.method === "session/prompt" && request.sessionId ? [request.sessionId] : []))
      this.running = false
      for (const [id, pending] of this.pending) {
        const detail = (pending.method === "initialize" || pending.method === "session/new") ? this.formatRecentStderr() : ""
        pending.reject(new KiroACPConnectionError(`Process error: ${err.message}${detail}`))
        clearTimeout(pending.timer ?? undefined)
        this.pending.delete(id)
      }
    })

    this.readline = createInterface({ input: this.process.stdout! })
    this.readlineClosed = false
    this.readline.once("close", () => { this.readlineClosed = true })
    this.readline.on("line", (line) => this.handleLine(line))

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
    const error = this.engine.checkInitialize(initResult)
    if (error) throw new KiroACPError(error, -1)
    this.logDirectory = this.engine.logDir(initResult)
    this.supportsClose = !!(initResult.agentCapabilities?.sessionCapabilities as { close?: unknown } | undefined)?.close
    processFailed(this, false)
    return initResult
  }

  /**
   * Stop the client and release everything it owns.
   *
   * Two independent phases:
   * 1. Terminate the child process - only when one is still running. Waits for
   *    a clean exit, falling back to SIGTERM after STOP_TIMEOUT_MS.
   * 2. Release resources - ALWAYS runs, even when the client never started or
   *    the child already crashed. Closes the IPC server, deletes the tools
   *    files and this client's own agent config file, rejects pending requests,
   *    and clears in-memory session state.
   *
   * Idempotent: a second call finds nothing left to release and resolves
   * without side effects. Each release step is guarded on its own, so one
   * failure cannot skip the rest. Never throws.
   */
  async stop(): Promise<void> {
    try { await this.stopTransport() } finally { forgetLostPrompts(this) }
  }

  private async stopTransport(): Promise<void> {
    const proc = this.process
    if (this.running && proc) {
      this.running = false
      proc.stdin?.end()

      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          proc.kill("SIGTERM")
          resolve()
        }, STOP_TIMEOUT_MS)

        proc.once("exit", () => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
    this.running = false

    await this.releaseResources()
  }

  /**
   * Release every resource this client may hold, regardless of whether the
   * child process is (or ever was) running. Safe to call repeatedly: every
   * step checks for and clears its own state, and every step is guarded so a
   * failure in one cannot prevent the others from running.
   */
  private async releaseResources(): Promise<void> {
    // Void proof and outstanding tokens before teardown can settle requests.
    this.instructionDelivery.advanceGeneration()
    this.forSessionObservers(observer => observer.stopped())
    this.sessionObservers.clear()
    try {
      this.readline?.close()
    } catch {
      // Already closed
    }
    this.readline = null
    this.process = null

    for (const [, pending] of this.pending) {
      try {
        clearTimeout(pending.timer ?? undefined)
        pending.reject(new KiroACPConnectionError("Client stopped"))
      } catch {
        // A rejection handler that throws must not block the rest of teardown
      }
    }
    this.pending.clear()
    this.metadata.clear()
    this.modeErrors.clear()
    this.restoreFailures.clear()
    this.bridgeErrors.clear()
    this.modeRestorations.clear()
    this.loadedSessions.clear()
    this.closingSessions.clear()
    this.sessions.clear()
    this.ownedSessions.clear()
    for (const listeners of this.configListeners.values()) for (const listener of listeners) listener()
    this.configListeners.clear()
    this.configUpdates.clear()
    this.sessionUsage.clear()
    this.logDirectory = undefined
    this.loadingSessions.clear()
    this.newSessionNotifications = []
    this.newSessionNotificationOverflow = false
    this.newSessionCreations.clear()
    this.newSessionRegistrations.clear()
    this.promptCallbacks.clear()
    this.promptTokens.clear()
    this.toolsReadyListeners.clear()
    this.availableTools = []
    this.sessionTools.clear()
    this.sessionToolTags.clear()
    this.sessionMcpEntries.clear()
    this.sessionBridgePaths.clear()
    this.startedToolless = false

    const ipcServer = this.ipcServer
    this.ipcServer = null
    this.ipcPort = null
    if (ipcServer) {
      try {
        await ipcServer.stop()
      } catch {
        // Server already closed or failed to close; nothing else depends on it
      }
    }

    const toolsFilePath = this.toolsFilePath
    this.toolsFilePath = null
    if (toolsFilePath) {
      try {
        unlinkSync(toolsFilePath)
      } catch {
        // Already gone
      }
    }

    const sessionToolsFiles = [...this.sessionToolsFiles]
    this.sessionToolsFiles.clear()
    for (const filePath of sessionToolsFiles) {
      try {
        unlinkSync(filePath)
      } catch {
        // Already gone
      }
    }

    if (this.agentConfigPath && this.options.agent) {
      this.agentConfigPath = null
      this.agentConfigHash = undefined
      // removeAgentConfig is best-effort and derives the same path that
      // writeAgentConfig produced for this name and instance.
      removeAgentConfig(this.options.cwd, this.options.agent, this.instanceId, this.engine.id === "v3")
    }
  }

  // -------------------------------------------------------------------------
  // Session management
  // -------------------------------------------------------------------------

  async createSession(): Promise<ACPSession> {
    return this.sendNewSession()
  }

  private async sendNewSession(mcpServers: AcpStdioMcpServer[] = [], toolsFilePath?: string): Promise<ACPSession> {
    const creation = Symbol()
    let registering: string | undefined
    this.newSessionCreations.add(creation)
    try {
      const result = await this.sendRequest("session/new",
        this.engine.newSessionParams(this.options.cwd, mcpServers, this.getAgentName()))
      if (!this.newSessionCreations.has(creation)) throw new KiroACPConnectionError("Client stopped before session registration")
      const session = result as ACPSession
      if (!session || typeof session !== "object" || typeof session.sessionId !== "string") {
        throw new KiroACPError("Invalid response from session/new: missing sessionId", -1)
      }
      if (this.engine.scopedTools) {
        if (this.sessionMcpEntries.has(session.sessionId) || this.sessions.has(session.sessionId) || this.loadingSessions.has(session.sessionId) || this.newSessionRegistrations.has(session.sessionId)) {
          throw new KiroACPError("Session ID is already registered", -1)
        }
        registering = session.sessionId
        this.newSessionRegistrations.set(registering, creation)
        /* A unique new-session response belongs to this creation even when its mode is refused.
           Bind cleanup resources before callbacks; ownership alone does not admit prompts or permissions. */
        this.ownedSessions.add(registering)
        if (toolsFilePath && mcpServers.length) this.sessionBridgePaths.set(registering, toolsFilePath)
      }
      this.sessionMcpEntries.set(session.sessionId, mcpServers)
      if (this.engine.scopedTools) {
        if (this.newSessionNotificationOverflow) throw new KiroModeError()
        this.loadingSessions.add(session.sessionId)
        try {
          for (const notification of this.newSessionNotifications) {
            if ((notification.params as { sessionId?: unknown })?.sessionId === session.sessionId) this.handleNotification(notification)
          }
        } finally { this.loadingSessions.delete(session.sessionId) }
        if (this.newSessionRegistrations.get(session.sessionId) !== creation) throw new KiroACPError("Kiro session was closed", -1, { reason: KIRO_SESSION_CLOSED_REASON })
      }
      this.validateSessionMode(session)
      this.cacheSession(session)
      return session
    } catch (error) {
      if (registering !== undefined && this.newSessionRegistrations.get(registering) === creation) await this.closeSession(registering)
      throw error
    } finally {
      if (registering !== undefined) {
        if (this.newSessionRegistrations.get(registering) === creation) this.newSessionRegistrations.delete(registering)
        this.newSessionNotifications = this.newSessionNotifications.filter(notification => (notification.params as { sessionId?: unknown })?.sessionId !== registering)
      }
      this.newSessionCreations.delete(creation)
      if (this.newSessionCreations.size === 0) {
        this.newSessionNotifications = []
        this.newSessionNotificationOverflow = false
      }
    }
  }

  // Restate this session's recorded bridge unless a new tools file replaces it.
  async loadSession(sessionId: string, toolsFilePath?: string): Promise<ACPSession> {
    this.assertSessionMode(sessionId)
    this.assertSessionIdle(sessionId)
    const previousPath = this.engine.id === "v3" ? this.sessionBridgePaths.get(sessionId) : undefined
    const effectivePath = previousPath ?? toolsFilePath
    if (previousPath && toolsFilePath && toolsFilePath !== previousPath) {
      const content = readFileSync(toolsFilePath, "utf8")
      const temporary = `${previousPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
      writeFileSync(temporary, content, { mode: 0o600 })
      renameSync(temporary, previousPath)
    }
    const mcpServers: AcpStdioMcpServer[] = previousPath
      ? (this.sessionMcpEntries.get(sessionId) ?? [])
      : toolsFilePath
      ? this.mcpEntriesForToolsFile(toolsFilePath)
      : (this.sessionMcpEntries.get(sessionId) ?? [])
    this.loadingSessions.add(sessionId)
    this.configUpdates.delete(sessionId)
    const restoration = this.engine.id === "v3" && this.options.agent ? {} : undefined
    if (restoration) this.modeRestorations.set(sessionId, restoration)
    try {
      const result = await this.sendRequest("session/load",
        this.engine.loadParams(sessionId, this.options.cwd, mcpServers, this.getAgentName()))
      if (this.engine.scopedTools && (!this.loadingSessions.has(sessionId) ||
        (restoration && this.modeRestorations.get(sessionId) !== restoration))) throw new KiroModeError()
      const session = result as ACPSession
      if (!session || typeof session !== "object") {
        throw new KiroACPError("Invalid response from session/load: expected object", -1)
      }
      if (!session.sessionId) session.sessionId = sessionId
      if (this.engine.scopedTools) this.loadedSessions.add(session.sessionId)
      this.sessionMcpEntries.set(session.sessionId, mcpServers)
      if (this.modeRestorations.has(sessionId)) {
        await this.restoreSessionMode(session)
        if (this.modeRestorations.get(sessionId)?.modeId !== this.getAgentName()) {
          const failure = new KiroSessionRestoreError(sessionId)
          this.restoreFailures.set(sessionId, failure)
          throw failure
        }
        this.modeRestorations.delete(sessionId)
        this.assertSessionMode(sessionId)
      } else this.validateSessionMode(session)
      this.cacheSession(session)
      this.validateSessionMode(session)
      if (this.engine.scopedTools && effectivePath && mcpServers.length) this.sessionBridgePaths.set(session.sessionId, effectivePath)
      return session
    } catch (error) {
      if (restoration && this.modeRestorations.get(sessionId) === restoration && !this.sessionError(sessionId)) {
        this.restoreFailures.set(sessionId, new KiroSessionRestoreError(sessionId))
      }
      const modeError = this.modeErrors.get(sessionId)
      if (modeError) throw modeError
      throw error
    } finally {
      this.loadingSessions.delete(sessionId)
      if (this.modeRestorations.get(sessionId) === restoration) this.modeRestorations.delete(sessionId)
    }
  }

  /** @internal Re-read the written profile digest before reuse; changes require rewrite and mode confirmation.
   * v3 agent sessions stay blocked until confirmation; other engines and agentless clients bypass repair. */
  async repairAgentMode(sessionId?: string): Promise<boolean> {
    if (this.engine.id !== "v3" || !this.options.agent) return true
    if (sessionId) this.assertSessionIdle(sessionId)
    let changed = false
    if (this.agentConfigPath) {
      try { changed = createHash("sha256").update(readFileSync(this.agentConfigPath)).digest("hex") !== this.agentConfigHash }
      catch { changed = true }
    }
    if (!changed && (!sessionId || !this.modeErrors.has(sessionId))) return true
    this.setupAgentConfig()
    const target = sessionId
    if (!target || !this.sessions.has(target)) return true
    try {
      await this.confirmSessionMode(target, this.getAgentName()!)
      return true
    } catch (error) {
      if (!(error instanceof KiroModeError || error instanceof KiroSessionRestoreError)) {
        if (error instanceof KiroACPConnectionError || error instanceof KiroBridgeError ||
          (error instanceof KiroACPError && (error.data as { reason?: unknown } | undefined)?.reason === KIRO_SESSION_CLOSED_REASON)) throw error
        throw new KiroModeError(error)
      }
      appendDebugRecord({ repair: target, error: error.message })
      return false
    }
  }

  private async confirmSessionMode(sessionId: string, modeId: string): Promise<void> {
    this.assertSessionIdle(sessionId)
    const cached = this.sessions.get(sessionId)
    if (!cached || this.closingSessions.has(sessionId)) throw new KiroACPError("Kiro session was closed", -1, { reason: KIRO_SESSION_CLOSED_REASON })
    const previous = this.modeErrors.get(sessionId) ?? new KiroModeError()
    const restoration = { previousError: previous, previousRestore: this.restoreFailures.get(sessionId) }
    this.modeErrors.set(sessionId, previous)
    this.modeRestorations.set(sessionId, restoration)
    const session: ACPSession = { ...cached, modes: { ...cached.modes, currentModeId: "" } }
    try {
      await this.restoreSessionMode(session, modeId)
      if (!this.running) throw new KiroACPConnectionError("Client is not running")
      const state = this.modeRestorations.get(sessionId)
      if (state !== restoration || state.failed || state.modeId !== modeId || this.sessions.get(sessionId) !== cached || this.closingSessions.has(sessionId)) throw new KiroModeError()
      const error = this.bridgeErrors.get(sessionId) ?? (this.restoreFailures.get(sessionId) !== restoration.previousRestore ? this.restoreFailures.get(sessionId) : undefined)
      if (error) throw error
      if (!this.validateSessionTools(sessionId)) throw new KiroModeError()
      this.modeRestorations.delete(sessionId)
      this.modeErrors.delete(sessionId)
      if (this.restoreFailures.get(sessionId) === restoration.previousRestore) this.restoreFailures.delete(sessionId)
      this.validateSessionMode(session)
      this.cacheSession(session)
    } catch (error) {
      const current = this.sessions.get(sessionId)
      if (current === cached || current === session) this.modeErrors.set(sessionId, previous)
      throw error
    } finally { if (this.modeRestorations.get(sessionId) === restoration) this.modeRestorations.delete(sessionId) }
  }

  /** @internal */
  assertSessionIdle(sessionId: string): void {
    if (!this.engine.scopedTools) return
    if (this.modeRestorations.has(sessionId)) throw new KiroModeError()
    if (this.promptTokens.has(sessionId)) throw new KiroACPError("Prompt already in progress", -1)
  }

  /** @internal */
  getResidentSession(sessionId: string): ACPSession | undefined {
    if (this.engine.id !== "v3" || !this.running || this.promptTokens.has(sessionId)) return undefined
    const session = this.sessions.get(sessionId)
    if (!session || this.modeRestorations.has(sessionId) || this.sessionError(sessionId)) return undefined
    this.validateSessionMode(session)
    return session
  }

  /** @internal */
  async closeSession(sessionId: string): Promise<void> {
    if (!this.engine.scopedTools) return
    this.closingSessions.add(sessionId)
    try {
      if (this.promptTokens.has(sessionId)) this.sendNotification("session/cancel", { sessionId })
      if (this.running && this.supportsClose && this.ownedSessions.has(sessionId)) await this.sendRequest("session/close", { sessionId }, V3_CONFIG_WAIT_MS)
    } catch {} finally { this.forgetSession(sessionId) }
  }

  /** @internal */
  canRecoverSessionPrompt(error: unknown): boolean {
    return this.engine.isHeldElsewhere(error)
  }

  private async restoreSessionMode(session: ACPSession, modeId = this.getAgentName()!): Promise<void> {
    const sessionId = session.sessionId
    const agent = modeId
    const state = this.modeRestorations.get(sessionId)!
    /* Re-read restoration identity and mode/restore/bridge errors after every wait.
       A missing or replaced v3 restoration refuses confirmation instead of reviving a retired session. */
    const assertRestoration = () => {
      if (!state || this.modeRestorations.get(sessionId) !== state) throw new KiroModeError()
      const restoreError = this.restoreFailures.get(sessionId)
      const error = this.bridgeErrors.get(sessionId) ?? (restoreError !== state.previousRestore ? restoreError : undefined) ?? this.modeErrors.get(sessionId)
      if (state.failed || (error && error !== state.previousError)) throw error ?? new KiroModeError()
    }
    assertRestoration()
    const reportedModes = [session.modes?.currentModeId,
      session.configOptions?.find((option) => option.id === "mode")?.currentValue,
      this.configUpdates.get(sessionId)?.find((option) => option.id === "mode")?.currentValue,
      state.modeId,
    ]
    if (reportedModes[0] !== agent || reportedModes.some((mode) => mode !== undefined && mode !== agent)) {
      this.sessionToolTags.delete(sessionId)
      state.modeId = undefined
      try {
        const result = await this.sendRequest("session/set_mode", { sessionId, modeId: agent }, V3_CONFIG_WAIT_MS) as {
          currentModeId?: unknown; modes?: { currentModeId?: unknown }; configOptions?: SessionConfigOption[]
        } | undefined
        assertRestoration()
        const confirmed = [result?.currentModeId, result?.modes?.currentModeId,
          result?.configOptions?.find((option) => option.id === "mode")?.currentValue,
        ].filter((mode) => mode !== undefined)
        if (confirmed.some((mode) => mode !== agent)) throw new KiroSessionRestoreError(sessionId)
        if (state.modeId === undefined && confirmed.includes(agent)) state.modeId = agent
        if (state.modeId !== agent) await this.waitForSession(sessionId, () => state.modeId !== undefined, V3_CONFIG_WAIT_MS, state.previousError)
        assertRestoration()
        if (!this.running) throw new KiroACPConnectionError("Client is not running")
        if (state.modeId === undefined) throw new KiroACPError(`Timed out waiting for mode confirmation after ${V3_CONFIG_WAIT_MS}ms`, -1)
        if (state.modeId !== agent) throw new KiroSessionRestoreError(sessionId)
      } catch (error) {
        if (error instanceof KiroSessionRestoreError) this.restoreFailures.set(sessionId, error)
        else if (typeof error === "object" && error !== null) this.modeConfirmationFailures.add(error)
        throw error
      }
    }
    session.modes = { ...session.modes, currentModeId: agent, availableModes: session.modes?.availableModes ?? [] }
    const options = (this.configUpdates.get(sessionId) ?? session.configOptions)?.map((option) =>
      option.id === "mode" ? { ...option, currentValue: agent } : option)
    if (options) {
      session.configOptions = options
      this.configUpdates.set(sessionId, options)
    }
    state.modeId = agent
  }

  private cacheSession(session: ACPSession): void {
    if (!this.engine.scopedTools) return
    if (this.engine.config) {
      const mode = session.configOptions?.find((option) => option.id === "mode")
      if (mode && !this.recordSessionMode(session.sessionId, mode.currentValue)) this.assertSessionMode(session.sessionId)
    }
    const options = this.configUpdates.get(session.sessionId)
    if (options) session.configOptions = options
    this.engine.config?.updateSession(session)
    this.sessions.set(session.sessionId, session)
  }

  private recordSessionMode(sessionId: string, modeId: unknown): boolean {
    const restoration = this.modeRestorations.get(sessionId)
    const failure = this.restoreFailures.get(sessionId)
    if (failure && failure !== restoration?.previousRestore) return false
    if (restoration) {
      restoration.modeId = modeId
      for (const listener of this.configListeners.get(sessionId) ?? []) listener()
      return !this.modeErrors.has(sessionId)
    }
    if (this.options.agent && modeId !== this.getAgentName()) {
      this.failSessionMode(sessionId)
      return false
    }
    if (this.modeErrors.has(sessionId)) return false
    const session = this.sessions.get(sessionId)
    if (session && typeof modeId === "string") session.modes.currentModeId = modeId
    return true
  }

  private failSessionMode(sessionId: string): void {
    const restoration = this.modeRestorations.get(sessionId)
    if (restoration) restoration.failed = true
    if (this.modeErrors.has(sessionId)) {
      for (const listener of this.configListeners.get(sessionId) ?? []) listener()
      return
    }
    const error = new KiroModeError()
    this.modeErrors.set(sessionId, error)
    if (this.promptTokens.has(sessionId)) {
      this.sendNotification("session/cancel", { sessionId })
      this.rejectSessionPrompts(sessionId, error)
    }
    for (const listener of this.configListeners.get(sessionId) ?? []) listener()
  }

  /** @internal */
  canRecoverSessionLoad(error: unknown, sessionId: string): boolean {
    if (error instanceof KiroBridgeError) return error.sessionId === sessionId
    if (error instanceof KiroSessionRestoreError) return error.sessionId === sessionId
    if (typeof error === "object" && error !== null && this.modeConfirmationFailures.has(error)) return false
    return !(error instanceof KiroModeError) && this.engine.isMissingSession(error, sessionId)
  }

  private failBridge(sessionId: string): void {
    if (this.bridgeErrors.has(sessionId)) return
    const error = new KiroBridgeError(sessionId)
    this.bridgeErrors.set(sessionId, error)
    const path = this.sessionBridgePaths.get(sessionId)
    if (path) this.ipcServer?.cancelLane?.(path)
    if (this.promptTokens.has(sessionId)) this.sendNotification("session/cancel", { sessionId })
    this.rejectSessionPrompts(sessionId, error)
  }

  private validateSessionMode(session: ACPSession): void {
    this.validateSessionTools(session.sessionId)
    this.assertSessionMode(session.sessionId)
    try {
      this.engine.checkSessionMode(session, this.getAgentName())
    } catch (error) {
      if (error instanceof KiroModeError) this.modeErrors.set(session.sessionId, error)
      throw error
    }
  }

  private forgetSession(sessionId: string): void {
    const path = this.sessionBridgePaths.get(sessionId)
    if (path) this.ipcServer?.cancelLane?.(path)
    if (this.toolsFilePath === path) this.toolsFilePath = null
    if (path) this.removeSessionToolsFile(path)
    this.sessionBridgePaths.delete(sessionId)
    this.rejectSessionPrompts(sessionId, new KiroACPError("Kiro session was closed", -1, { reason: KIRO_SESSION_CLOSED_REASON }))
    this.promptCallbacks.delete(sessionId)
    this.promptTokens.delete(sessionId)
    this.metadata.delete(sessionId)
    this.instructionDelivery.forget(sessionId)
    this.sessions.delete(sessionId)
    this.ownedSessions.delete(sessionId)
    this.sessionMcpEntries.delete(sessionId)
    this.sessionTools.delete(sessionId)
    this.availableTools = [...this.sessionTools.values()].flat()
    this.sessionToolTags.delete(sessionId)
    this.configUpdates.delete(sessionId)
    this.sessionUsage.delete(sessionId)
    this.modeRestorations.delete(sessionId)
    this.restoreFailures.delete(sessionId)
    this.bridgeErrors.delete(sessionId)
    this.modeErrors.delete(sessionId)
    this.loadedSessions.delete(sessionId)
    this.closingSessions.delete(sessionId)
    this.loadingSessions.delete(sessionId)
    this.newSessionRegistrations.delete(sessionId)
    this.forSessionObservers(observer => observer.forgotten(sessionId))
    for (const listener of this.configListeners.get(sessionId) ?? []) listener()
    this.configListeners.delete(sessionId)
    this.ipcServer?.getLaneRouter().unregister(sessionId)
  }

  /** @internal */
  async abandonSession(sessionId: string): Promise<void> { if (this.engine.scopedTools) await this.closeSession(sessionId) }

  private rejectSessionPrompts(sessionId: string, error: Error): void {
    for (const [id, pending] of this.pending) {
      if (pending.method !== "session/prompt" || pending.sessionId !== sessionId) continue
      this.pending.delete(id)
      clearTimeout(pending.timer ?? undefined)
      pending.reject(error)
    }
  }

  private validateSessionTools(sessionId: string): boolean {
    if (this.engine.id !== "v3" || !this.options.agent || !this.sessionMcpEntries.has(sessionId)) return true
    const entries = this.sessionMcpEntries.get(sessionId)!
    for (const item of this.sessionToolTags.get(sessionId) ?? []) {
      const tag = typeof item === "string" ? item : (item as { tag?: unknown } | null)?.tag
      const source = typeof item === "object" && item !== null ? (item as { source?: unknown }).source : undefined
      if ((tag === "load_resource" || tag === "tool_call") && source === "builtin") continue
      const match = typeof tag === "string" ? /^@([^/]+)\/.+$/.exec(tag) : null
      if (match && (source === undefined || source === "mcp") && entries.some((entry) => entry.name === match[1])) continue
      this.failSessionMode(sessionId)
      return false
    }
    return true
  }

  /** @internal */
  assertSessionMode(sessionId: string): void {
    const error = this.sessionError(sessionId)
    if (error) throw error
    if (this.modeRestorations.has(sessionId)) throw new KiroModeError()
  }

  /** @internal Capture registered session identity before an action can wait. */
  getSessionGeneration(sessionId: string): object | undefined { return this.sessions.get(sessionId) }

  /** @internal Recheck registered identity and combined safety immediately before v3 actions.
   * Unknown, retired or replaced identities refuse; v2 and load admission retain their separate paths. */
  assertSessionAction(sessionId: string, generation: object | undefined): void {
    if (!this.engine.scopedTools) return
    this.assertSessionMode(sessionId)
    if (!this.running || !generation || this.sessions.get(sessionId) !== generation) {
      throw new KiroACPError("Kiro session was closed", -1, { reason: KIRO_SESSION_CLOSED_REASON })
    }
  }

  private sessionError(sessionId: string): Error | undefined { return this.modeErrors.get(sessionId) ?? this.restoreFailures.get(sessionId) ?? this.bridgeErrors.get(sessionId) ?? (this.closingSessions.has(sessionId) ? new KiroACPError("Kiro session was closed", -1, { reason: KIRO_SESSION_CLOSED_REASON }) : undefined) }

  private async waitForSession(sessionId: string, ready: () => boolean, timeoutMs = V3_CONFIG_WAIT_MS, ignoredError?: Error): Promise<void> {
    const done = () => ready() || !this.running || (this.sessionError(sessionId) !== undefined && this.sessionError(sessionId) !== ignoredError) ||
      (!this.sessions.has(sessionId) && !this.loadingSessions.has(sessionId))
    if (done()) return
    await new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer)
        listeners.delete(changed)
        if (!listeners.size) this.configListeners.delete(sessionId)
        resolve()
      }
      const changed = () => { if (done()) finish() }
      const listeners = this.configListeners.get(sessionId) ?? new Set<() => void>()
      const timer = setTimeout(finish, timeoutMs)
      listeners.add(changed)
      this.configListeners.set(sessionId, listeners)
      changed()
    })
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
    if (this.engine.scopedTools && !this.sessions.has(sessionId)) throw new KiroModeError()
    this.assertSessionMode(sessionId)
    this.assertSessionIdle(sessionId)
    if (this.engine.id === "v3") {
      const previous = this.metadata.get(sessionId)
      this.metadata.set(sessionId, { sessionId, contextUsagePercentage: previous?.contextUsagePercentage, ...(previous?.contextWindow ? { contextWindow: previous.contextWindow } : {}) })
    }

    const token = Symbol()
    this.promptTokens.set(sessionId, token)
    this.promptCallbacks.set(sessionId, onUpdate)

    let abortHandler: (() => void) | undefined
    if (signal) {
      abortHandler = () => {
        if (!this.running) {
          this.rejectSessionPrompts(sessionId, new KiroACPConnectionError("Client is not running"))
          return
        }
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
      // No timeout — tool execution can take arbitrarily long.
      // The abort signal is the proper cancellation mechanism.
      const result = await this.sendRequest(
        "session/prompt",
        { sessionId, prompt },
        0,
      )
      const promptResult = result as { stopReason: string }
      if (!promptResult || typeof promptResult !== "object" || typeof promptResult.stopReason !== "string") {
        throw new KiroACPError("Invalid response from session/prompt: missing stopReason", -1)
      }
      if (this.engine.scopedTools && this.sessions.has(sessionId)) this.ownedSessions.add(sessionId)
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
    if (this.engine.config) {
      const generation = this.getSessionGeneration(sessionId)
      this.assertSessionAction(sessionId, generation)
      await this.waitForModelOption(sessionId, modelId)
      this.assertSessionAction(sessionId, generation)
      await this.setConfigOption(sessionId, "model", modelId)
      return
    }
    await this.executeCommand(sessionId, "model", { value: modelId })
  }

  /** @internal */
  async waitForModelOption(sessionId: string, requestedModel?: string): Promise<void> {
    if (!this.engine.config) return
    const catalogReady = (): boolean => {
      const options = this.sessions.get(sessionId)?.configOptions
      const model = options?.find(option => option.id === "model")
      if (!model) return false
      // A bare single-model catalogue may still be a bootstrap placeholder.
      // Metadata, effort options or additional choices allow it to settle sooner.
      const values = Array.isArray(model.options) ? model.options.filter(option => option && typeof option.value === "string" && option.value.length > 0) : []
      const sole = values.length === 1 ? values[0] : undefined
      const meta = sole?._meta?.kiro
      return !sole || (typeof sole.description === "string" && sole.description.trim().length > 0) ||
        (typeof meta === "object" && meta !== null && !Array.isArray(meta)) ||
        options!.some(option => option.id === "effortLevel")
    }
    await this.waitForSession(sessionId, () => catalogReady() || !this.sessions.has(sessionId))
    this.assertSessionMode(sessionId)
    if (!this.running) throw new KiroACPConnectionError("Client is not running")
    const model = this.sessions.get(sessionId)?.configOptions?.find(option => option.id === "model")
    const soleRequested = requestedModel !== undefined && model?.options?.length === 1 && model.options[0]?.value === requestedModel
    if (!catalogReady() && !soleRequested) throw new KiroACPError(`Model options did not become available within ${V3_CONFIG_WAIT_MS}ms`, -1)
  }

  async setEffort(sessionId: string, level: KiroEffort): Promise<CommandResult> {
    if (this.engine.config) {
      const generation = this.getSessionGeneration(sessionId)
      this.assertSessionAction(sessionId, generation)
      await this.waitForEffortOption(sessionId)
      this.assertSessionAction(sessionId, generation)
      const session = this.sessions.get(sessionId)
      const effort = session?.configOptions?.find((option) => option.id === "effortLevel")
      if (effort) {
        if (effort.currentValue !== level) await this.setConfigOption(sessionId, "effortLevel", level)
      } else if (session && this.engine.config.supportsEffort(session) === true) {
        return { success: false, message: `Effort options did not become available within ${V3_CONFIG_WAIT_MS}ms` }
      }
      return { success: true, message: "" }
    }
    return this.executeCommand(sessionId, "effort", { value: level })
  }

  private async waitForEffortOption(sessionId: string): Promise<void> {
    const ready = (): boolean => {
      const session = this.sessions.get(sessionId)
      return !session || this.modeErrors.has(sessionId) ||
        session.configOptions?.some((option) => option.id === "effortLevel") === true ||
        this.engine.config!.supportsEffort(session) !== true
    }
    await this.waitForSession(sessionId, ready)
  }

  async requestEffortOptions(
    sessionId: string,
  ): Promise<EffortOptionsResult | undefined> {
    if (this.engine.config) {
      const session = this.sessions.get(sessionId)
      return session ? this.engine.config.effortOptions(session) : undefined
    }
    const result = await this.sendRequest("_kiro.dev/commands/options", {
      sessionId,
      command: "effort",
      partial: "",
    })
    return parseEffortOptions(result)
  }

  private async setConfigOption(sessionId: string, configId: string, value: string): Promise<void> {
    this.assertSessionMode(sessionId)
    const originalSession = this.sessions.get(sessionId)
    if (!originalSession) throw new KiroModeError()
    const previous = this.configUpdates.get(sessionId)
    const result = await this.sendRequest("session/set_config_option", { sessionId, configId, value }) as { configOptions?: SessionConfigOption[] } | undefined
    this.assertSessionMode(sessionId)
    if (this.sessions.get(sessionId) !== originalSession) throw new KiroModeError()
    if (!Array.isArray(result?.configOptions)) {
      throw new KiroACPError("Invalid response from session/set_config_option: missing configOptions", -1)
    }
    const reportedMode = result.configOptions.find((option) => option.id === "mode")
    if (reportedMode && !this.recordSessionMode(sessionId, reportedMode.currentValue)) this.assertSessionMode(sessionId)
    const session = this.sessions.get(sessionId)
    if (session) {
      const updated = this.configUpdates.get(sessionId)
      const options = updated && updated !== previous ? updated : result.configOptions
      const mode = options.find((option) => option.id === "mode")
      if (mode && !this.recordSessionMode(sessionId, mode.currentValue)) this.assertSessionMode(sessionId)
      session.configOptions = options
      this.engine.config!.updateSession(session)
      for (const listener of this.configListeners.get(sessionId) ?? []) listener()
    }
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    if (this.engine.id === "v3") {
      if (this.options.agent && modeId !== this.getAgentName()) throw new KiroModeError()
      await this.confirmSessionMode(sessionId, modeId)
      return
    }
    await this.sendRequest("session/set_mode", { sessionId, modeId })
  }

  async steer(sessionId: string, text: string): Promise<boolean> {
    const generation = this.getSessionGeneration(sessionId)
    this.assertSessionAction(sessionId, generation)
    const result = await this.sendRequest("_session/steer", { sessionId, message: text }, 10_000)
    this.assertSessionAction(sessionId, generation)
    return typeof result === "object" && result !== null && (result as { queued?: unknown }).queued === true
  }

  async clearSteers(sessionId: string): Promise<void> {
    const generation = this.getSessionGeneration(sessionId)
    this.assertSessionAction(sessionId, generation)
    await this.sendRequest("_session/steer/clear", { sessionId }, 10_000)
    this.assertSessionAction(sessionId, generation)
  }

  onSteeringInjected(listener: (sessionId: string, text: string) => void): () => void {
    this.steeringListeners.add(listener)
    return () => { this.steeringListeners.delete(listener) }
  }

  // -------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------

  private forSessionObservers(action: (observer: SessionLifecycleObserver) => void): void {
    for (const reference of this.sessionObservers) {
      const observer = reference.deref()
      if (observer) action(observer)
      else this.sessionObservers.delete(reference)
    }
  }

  /** @internal Prune dead owners on registration; shutdown releases all observer references. */
  observeSessions(observer: SessionLifecycleObserver): () => void {
    this.forSessionObservers(() => {})
    const reference = new WeakRef(observer)
    this.sessionObservers.add(reference)
    return () => { this.sessionObservers.delete(reference) }
  }

  /** Run a native command; v3 clear closes the old session and returns a replacement data.sessionId. @since 3.4.0 */
  async executeCommand(
    sessionId: string,
    command: string,
    args: Record<string, unknown> = {},
  ): Promise<CommandResult> {
    const generation = this.getSessionGeneration(sessionId)
    this.assertSessionAction(sessionId, generation)
    const history = this.engine.historyCommand?.(command, sessionId)
    if (history) this.assertSessionMode(sessionId)
    if (history?.kind === "clear") {
      const previous = this.sessionBridgePaths.get(sessionId)
      const path = previous ? this.createSessionToolsFilePath(randomBytes(4).toString("hex")) : undefined
      if (path) writeFileSync(path, readFileSync(previous!), { mode: 0o600 })
      const entries = path ? this.mcpEntriesForToolsFile(path) : this.sessionMcpEntries.get(sessionId) ?? []
      const session = await this.sendNewSession(entries, path)
      try { this.assertSessionAction(sessionId, generation) }
      catch (error) { await this.closeSession(session.sessionId); throw error }
      this.forSessionObservers(observer => observer.replaced(sessionId, session.sessionId))
      await this.closeSession(sessionId)
      return { success: true, message: "", data: { sessionId: session.sessionId } }
    }
    const result = await this.sendRequest(history?.method ?? "_kiro.dev/commands/execute", history?.params ?? {
      sessionId,
      command: { command, args },
    })
    this.assertSessionAction(sessionId, generation)
    if (history?.kind === "compact" && typeof result === "object" && result !== null && !Array.isArray(result)) {
      const reply = result as Partial<CommandResult>
      if (reply.success !== undefined && typeof reply.success !== "boolean") throw new KiroACPError(`Invalid response from ${history.method}: invalid success field`, -1)
      return { ...reply, success: reply.success !== false, message: typeof reply.message === "string" ? reply.message : "" }
    }
    const commandResult = result as CommandResult
    if (!commandResult || typeof commandResult !== "object" || typeof commandResult.success !== "boolean") {
      throw new KiroACPError(`Invalid response from ${history?.method ?? "_kiro.dev/commands/execute"}: missing success field`, -1)
    }
    return history ? { ...commandResult, message: commandResult.message ?? "" } : commandResult
  }

  // -------------------------------------------------------------------------
  // Metadata
  // -------------------------------------------------------------------------

  getMetadata(sessionId: string): SessionMetadata | undefined {
    return this.metadata.get(sessionId)
  }

  getAllMetadata(): SessionMetadata[] {
    if (this.engine.id === "v3") {
      const ids = new Set([...this.metadata.keys(), ...this.sessionUsage.keys()])
      return [...ids].map((sessionId) => ({
        ...this.metadata.get(sessionId), sessionId,
        ...(this.sessionUsage.has(sessionId) ? { meteringUsage: this.sessionUsage.get(sessionId) } : {}),
      }))
    }
    return [...this.metadata.values()]
  }

  // -------------------------------------------------------------------------
  // Health
  // -------------------------------------------------------------------------

  isRunning(): boolean {
    return this.running
  }

  getStderr(): string {
    return this.stderrBuffer
  }

  private formatRecentStderr(): string {
    const stderr = this.stderrBuffer.trim()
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

  /** @internal */
  getEngine(): "v2" | "v3" {
    return this.engine.id
  }


  /** @internal */
  getStallLog(): { path: string; format: "text" | "jsonl" } | undefined {
    return this.engine.stallLog(this.logDirectory)
  }

  getAgentName(): string | undefined {
    if (!this.options.agent) return undefined
    return this.uniqueAgentName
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
    return new ACPClient(this.getOptions())
  }

  getAvailableTools(): AvailableTool[] {
    return [...this.availableTools]
  }

  getToolsFilePath(): string | null {
    return this.toolsFilePath
  }

  /** @internal */
  getSessionToolsFilePath(sessionId: string): string | undefined {
    if (this.engine.id !== "v3" || !this.running || this.promptTokens.has(sessionId) || this.bridgeErrors.has(sessionId)) return undefined
    return this.sessionBridgePaths.get(sessionId)
  }

  /**
   * Get or create the tools file path for this client instance.
   * Path: `{tmpdir}/kiro-acp/tools-{cwdHash}-{instanceId}.json`
   */
  getOrCreateToolsFilePath(): string {
    if (this.toolsFilePath) return this.toolsFilePath

    const toolsDir = join(tmpdir(), "kiro-acp")
    mkdirSync(toolsDir, { recursive: true, mode: 0o700 })
    chmodSync(toolsDir, 0o700) // Ensure correct perms even if dir pre-existed
    const cwdHash = createHash("md5").update(this.options.cwd).digest("hex").slice(0, 8)
    this.toolsFilePath = join(toolsDir, `tools-${cwdHash}-${this.instanceId}.json`)
    return this.toolsFilePath
  }

  /**
   * Create a unique tools file path for a specific ACP session.
   * Path: `{tmpdir}/kiro-acp/tools-{cwdHash}-{sessionUniqueId}.json`
   */
  createSessionToolsFilePath(sessionUniqueId: string): string {
    const toolsDir = join(tmpdir(), "kiro-acp")
    mkdirSync(toolsDir, { recursive: true, mode: 0o700 })
    chmodSync(toolsDir, 0o700) // Ensure correct perms even if dir pre-existed
    const cwdHash = createHash("md5").update(this.options.cwd).digest("hex").slice(0, 8)
    const filePath = join(toolsDir, `tools-${cwdHash}-${sessionUniqueId}.json`)
    this.sessionToolsFiles.add(filePath)
    return filePath
  }

  removeSessionToolsFile(filePath: string): void {
    this.sessionToolsFiles.delete(filePath)
    try {
      unlinkSync(filePath)
    } catch {
      // Already gone
    }
  }

  /** @internal */
  trackToolsFile(filePath: string): void {
    this.sessionToolsFiles.add(filePath)
  }

  async createSessionWithToolsPath(toolsFilePath: string): Promise<ACPSession> {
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
   * Resolves with current tools on timeout.
   */
  waitForToolsReady(options?: {
    timeoutMs?: number
    expectedTools?: string[]
    sessionId?: string
  }): Promise<AvailableTool[]> {
    const { timeoutMs = 5000, expectedTools, sessionId } = options ?? {}
    const scoped = this.engine.id === "v3"
    if (scoped && !sessionId) return Promise.resolve([])
    const current = (): AvailableTool[] => scoped ? this.sessionTools.get(sessionId!) ?? [] : this.availableTools
    const ready = (tools: AvailableTool[]): boolean => !expectedTools || expectedTools.every((name) => tools.some((tool) => tool.name === name))
    if (scoped && this.sessionTools.has(sessionId!) && ready(current())) return Promise.resolve(current())

    return new Promise<AvailableTool[]>((resolve) => {
      const timer = setTimeout(() => {
        this.removeToolsReadyListener(handler)
        resolve(current())
      }, timeoutMs)

      const handler = (tools: AvailableTool[], toolsSessionId?: string): void => {
        if (scoped && toolsSessionId !== sessionId) return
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
    // Assumes the length limit applies after stripping; a wrong guess only falls back to the timeout.
    const reportedExpectedTools = this.engine.id === "v3" ? [...new Set(expectedTools)] : [...new Set(expectedTools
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
            const tmpPath = `${toolsFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
            writeFileSync(tmpPath, JSON.stringify(parsed, null, 2), { mode: 0o600 })
            renameSync(tmpPath, toolsFile)
          }
        } catch {
          // Will be handled by writeToolsFile later
        }
      }
    }

    const config = this.engine.agentConfig({
      name: this.uniqueAgentName,
      prompt: this.options.agentPrompt,
    })
    const write = this.engine.id === "v3" ? writeV3AgentConfig : writeAgentConfig
    this.agentConfigPath = write(this.options.cwd, this.options.agent!, config, this.instanceId)
    this.agentConfigHash = createHash("sha256").update(readFileSync(this.agentConfigPath)).digest("hex")
  }

  /**
   * Walk up parent directories from `startDir`, checking for mcp-bridge.mjs
   * in node_modules (both standard and Bun's .bun cache).
   */
  private findBridgeInAncestors(startDir: string, maxDepth = 10): string | undefined {
    let dir = startDir
    for (let i = 0; i < maxDepth; i++) {
      const candidate = join(dir, "node_modules", "kiro-acp-ai-provider", "dist", "mcp-bridge.mjs")
      if (existsSync(candidate)) return candidate

      const bunDir = join(dir, "node_modules", ".bun")
      if (existsSync(bunDir)) {
        try {
          for (const entry of readdirSync(bunDir)) {
            if (entry.includes("kiro-acp-ai-provider")) {
              const cached = join(bunDir, entry, "node_modules", "kiro-acp-ai-provider", "dist", "mcp-bridge.mjs")
              if (existsSync(cached)) return cached
            }
          }
        } catch { /* ignore */ }
      }

      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
    return undefined
  }

  private assertTrustedExtractionAncestors(dataDir: string): void {
    if (process.platform === "win32") return
    /* Check lexical link owners and resolved directories before and after creation.
       POSIX trusts only current/root owners; writable directory ancestors require the sticky bit. */
    const pending = [dirname(resolve(dataDir))], checked = new Set<string>()
    const uid = process.getuid?.()
    try {
      while (pending.length) {
        const path = pending.pop()!
        if (checked.has(path)) continue
        checked.add(path)
        const entry = lstatSync(path, { throwIfNoEntry: false })
        if (entry) {
          if (entry.isSymbolicLink() && entry.uid !== uid && entry.uid !== 0) throw new KiroACPConnectionError("Unsafe MCP bridge extraction directory")
          const info = statSync(path), real = realpathSync(path)
          if (!info.isDirectory() || (info.uid !== uid && info.uid !== 0) || ((info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0)) {
            throw new KiroACPConnectionError("Unsafe MCP bridge extraction directory")
          }
          if (real !== path) pending.push(real)
        }
        const parent = dirname(path)
        if (parent !== path) pending.push(parent)
      }
    } catch { throw new KiroACPConnectionError("Unsafe MCP bridge extraction directory") }
  }

  private trustedExtractionDirectory(dataDir: string): string {
    this.assertTrustedExtractionAncestors(dataDir)
    const bridgeDir = join(dataDir, "kiro-acp-ai-provider")
    /* Recheck root and leaf before writes or cached reuse; unsafe ownership, permissions or links refuse extraction.
       Windows retains directory/link checks but has no meaningful POSIX uid or mode oracle. */
    const checkDirectory = (path: string): void => {
      const info = lstatSync(path)
      if (!info.isDirectory() || info.isSymbolicLink() || (process.platform !== "win32" &&
        (info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0))) {
        throw new KiroACPConnectionError("Unsafe MCP bridge extraction directory")
      }
    }
    for (const path of [dataDir, bridgeDir]) {
      if (!lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path, { recursive: true, mode: 0o700 })
      checkDirectory(path)
    }
    const canonical = realpathSync(bridgeDir)
    for (const path of [dirname(canonical), canonical]) checkDirectory(path)
    this.assertTrustedExtractionAncestors(dirname(canonical))
    return canonical
  }

  /**
   * Resolve the MCP bridge script to a real filesystem path.
   *
   * Handles: dev symlinks, npm/bun installs, Bun-compiled binaries
   * (virtual /$bunfs paths), .bun cache, ancestor node_modules, and
   * XDG extraction for compiled binaries.
   */
  private resolveBridgePath(): string {
    if (this.resolvedBridgePath) {
      if (this.extractedBridgeDirectory) this.trustedExtractionDirectory(dirname(this.extractedBridgeDirectory))
      return this.resolvedBridgePath
    }

    // Strategy 1: Direct path next to this module (dev with file: symlink)
    try {
      if (typeof import.meta?.url === "string" && import.meta.url) {
        const currentDir = dirname(fileURLToPath(import.meta.url))
        const directPath = join(currentDir, "mcp-bridge.mjs")
        if (!directPath.includes("$bunfs") && existsSync(directPath)) {
          this.resolvedBridgePath = directPath
          return directPath
        }
      }
    } catch {
      // import.meta.url not available (CJS)
    }

    // Strategy 2: node_modules in cwd
    const nmBase = join(this.options.cwd, "node_modules")

    const directNm = join(nmBase, "kiro-acp-ai-provider", "dist", "mcp-bridge.mjs")
    if (existsSync(directNm)) {
      this.resolvedBridgePath = directNm
      return directNm
    }

    // Check bun's .bun cache
    const bunDir = join(nmBase, ".bun")
    if (existsSync(bunDir)) {
      try {
        const entries = readdirSync(bunDir)
        for (const entry of entries) {
          if (entry.includes("kiro-acp-ai-provider")) {
            const cached = join(
              bunDir,
              entry,
              "node_modules",
              "kiro-acp-ai-provider",
              "dist",
              "mcp-bridge.mjs",
            )
            if (existsSync(cached)) {
              this.resolvedBridgePath = cached
              return cached
            }
          }
        }
      } catch {
        // Ignore
      }
    }

    // Strategy 3: Walk up from cwd
    const fromCwd = this.findBridgeInAncestors(this.options.cwd)
    if (fromCwd) {
      this.resolvedBridgePath = fromCwd
      return fromCwd
    }

    // Strategy 4: Relative to binary/executable path
    const binDir = dirname(process.argv[0] || "")
    if (binDir) {
      const fromBin = this.findBridgeInAncestors(binDir)
      if (fromBin) {
        this.resolvedBridgePath = fromBin
        return fromBin
      }
    }

    // Strategy 5: Extract embedded bridge to XDG data directory (compiled binary)
    if (MCP_BRIDGE_SOURCE) {
      const dataDir = getXdgDataHome()
      const bridgeDir = this.trustedExtractionDirectory(dataDir)
      this.extractedBridgeDirectory = bridgeDir
      const digest = createHash("sha256").update(MCP_BRIDGE_SOURCE).digest("hex")
      const bridgePath = join(bridgeDir, `mcp-bridge-${digest}.mjs`)

      if (existsSync(bridgePath)) {
        try {
          if (readFileSync(bridgePath, "utf-8") === MCP_BRIDGE_SOURCE) {
            this.resolvedBridgePath = bridgePath
            return bridgePath
          }
        } catch { /* re-extract below */ }
      }

      mkdirSync(bridgeDir, { recursive: true, mode: 0o700 })

      // Best-effort cleanup of the legacy `.js` extraction (pre-1.7.8).
      // The old file fails to load under Node because the XDG dir has no
      // package.json declaring `"type": "module"`. Removing it avoids
      // confusion and keeps the directory tidy.
      try {
        unlinkSync(join(bridgeDir, "mcp-bridge.js"))
      } catch { /* not present, ignore */ }

      const tmpPath = `${bridgePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
      writeFileSync(tmpPath, MCP_BRIDGE_SOURCE, { mode: 0o600, flag: "wx" })
      renameSync(tmpPath, bridgePath)

      this.resolvedBridgePath = bridgePath
      return bridgePath
    }

    throw new KiroACPConnectionError(
      "Could not find mcp-bridge.mjs. Ensure kiro-acp-ai-provider is installed.",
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
      if (!this.running || !this.process?.stdin?.writable) {
        reject(new KiroACPConnectionError("Client is not running"))
        return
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
              const auth = verifyAuth({ env: this.options.env })
              if (auth.installed && !auth.authenticated && !auth.inconclusive) {
                reject(new KiroACPError(NOT_LOGGED_IN_MESSAGE, -1, { reason: KIRO_NOT_LOGGED_IN_REASON }))
                return
              }
            }
            reject(this.createTimeoutError(method, timeoutMs))
          }, timeoutMs)
        : null

      this.pending.set(id, { resolve, reject, method, timer, sessionId })

      const line = JSON.stringify(request) + "\n"
      this.process!.stdin!.write(line)
    })
  }

  private sendNotification(method: string, params: unknown): void {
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

  private handleLine(line: string): void {
    const trimmed = line.trim()
    if (!trimmed) return

    let msg: JsonRpcMessage
    try {
      msg = JSON.parse(trimmed) as JsonRpcMessage
    } catch {
      return
    }

    if (this.engine.scopedTools && (typeof msg !== "object" || msg === null || Array.isArray(msg))) return

    const hasId = "id" in msg && msg.id !== undefined
    const hasMethod = "method" in msg && typeof (msg as { method?: unknown }).method === "string"

    try {
      if (hasId && !hasMethod) {
        this.handleResponse(msg as JsonRpcResponse)
      } else if (hasId && hasMethod) {
        this.handleServerRequest(msg as JsonRpcServerRequest)
      } else if (hasMethod) {
        this.handleNotification(msg as JsonRpcNotification)
      }
    } catch (error) {
      if (!this.engine.scopedTools) throw error
      this.containNotificationFailure(msg as JsonRpcNotification, error)
    }
  }

  private containNotificationFailure(msg: JsonRpcNotification, error?: unknown): void {
    const params = msg.params as { sessionId?: unknown; update?: { sessionUpdate?: unknown } } | undefined
    const sessionId = typeof params?.sessionId === "string" ? params.sessionId : undefined
    const updateKind = params?.update?.sessionUpdate
    const sensitive = ["_kiro/tools/didChange", "_kiro/mcp/status", "_kiro/customAgent/not_found"].includes(msg.method) ||
      (["session/update", "_kiro.dev/session/update"].includes(msg.method) && typeof updateKind === "string" && ["config_option_update", "current_mode_update"].includes(updateKind))
    // Malformed security state fails only its tracked session closed; other notifications are dropped.
    // This v3-only boundary contains handler exceptions and optional debug-write failures.
    if (sensitive && sessionId && (this.sessions.has(sessionId) || this.loadingSessions.has(sessionId) || this.promptTokens.has(sessionId))) {
      try { this.failSessionMode(sessionId) } catch {}
    }
    appendDebugRecord({ protocol: "invalid-notification", method: msg.method, sessionId, error: error instanceof Error ? error.name : "invalid-shape" })
  }

  private handleResponse(msg: JsonRpcResponse): void {
    const pending = this.pending.get(msg.id)
    if (!pending) return

    clearTimeout(pending.timer ?? undefined)
    this.pending.delete(msg.id)

    if (msg.error) {
      let errorMessage = msg.error.message || `JSON-RPC error (code: ${msg.error.code ?? "unknown"})`
      // -32603 is the generic JSON-RPC "Internal error"; the real cause is in
      // kiro-cli's stderr, which is otherwise only surfaced on timeouts/exits.
      // formatRecentStderr() returns "" when the buffer is empty and never throws.
      if (msg.error.code === -32603) {
        errorMessage += this.formatRecentStderr()
      }
      const loggedOut = msg.error.code === -32000 && containsNotLoggedInPhrase(errorMessage) &&
        ["initialize", "session/new", "session/prompt"].includes(pending.method)
      const data = loggedOut ? { ...(typeof msg.error.data === "object" && msg.error.data !== null ? msg.error.data : {}), reason: KIRO_NOT_LOGGED_IN_REASON } : msg.error.data
      pending.reject(new KiroACPError(errorMessage, msg.error.code, data))
    } else {
      pending.resolve(msg.result)
    }
  }

  private handleServerRequest(msg: JsonRpcServerRequest): void {
    switch (msg.method) {
      case "session/request_permission":
        this.handlePermissionRequest(msg.id, msg.params as PermissionRequest)
        break
      default:
        if (this.engine.id === "v3") {
          if (this.running && this.process?.stdin?.writable) this.process.stdin.write(JSON.stringify({
            jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" },
          }) + "\n")
        } else this.sendResponse(msg.id, null)
        break
    }
  }

  private handlePermissionRequest(id: number, request: PermissionRequest): void {
    const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
    const ids = new Set<string>()
    const options = Array.isArray(request?.options) && request.options.every(option => {
      if (!record(option)) return false
      const optionId = option.optionId ?? option.id
      if (typeof optionId !== "string" || !optionId || ids.has(optionId) ||
        (option.kind !== undefined && typeof option.kind !== "string")) return false
      ids.add(optionId)
      return true
    }) ? request.options : undefined
    if (this.engine.id === "v3" && (!record(request) || !options)) {
      this.sendResponse(id, { outcome: { outcome: "cancelled" } })
      return
    }
    const intervention = request?._meta?.kiro as { userInputReason?: unknown; toolId?: unknown } | undefined
    // A question marker cannot grant authority to a foreign request.
    if (this.engine.id === "v3" && intervention?.userInputReason === "failure-intervention") {
      const meta = request._meta!
      const noIdentity = ![meta, intervention].some(value => "mcpTool" in value || "mcpToolIdentity" in value || "serverName" in value)
      const sessionId = request.sessionId
      const own = typeof sessionId === "string" && this.ownedSessions.has(sessionId) && this.sessions.has(sessionId) &&
        !this.sessionError(sessionId) && !this.modeRestorations.has(sessionId)
      const exact = record(intervention) && intervention.toolId === "user_input" && noIdentity && own &&
        record(request.toolCall) && typeof request.toolCall.toolCallId === "string"
      const cancel = exact ? options!.find(option => (option.optionId ?? option.id) === "cancel" &&
        (option.kind === undefined || option.kind === "reject_once" || option.kind === "reject_always")) : undefined
      this.sendResponse(id, cancel ? { outcome: { outcome: "selected", optionId: "cancel" } } : { outcome: { outcome: "cancelled" } })
      if (exact) this.sendNotification("session/cancel", { sessionId })
      return
    }
    if (request?.sessionId && (this.sessionError(request.sessionId) || this.modeRestorations.has(request.sessionId))) {
      this.sendResponse(id, ACPClient.selectPermissionDecision(request, "reject_once", this.engine.permissionOptionAllowed))
      return
    }
    // Match CLI identity to the recorded session binding before handler dispatch.
    // Only an offered allow_once approves that bridge; a missing option cancels.
    const serverName = this.engine.permissionServerName(request)
    if (
      typeof request?.sessionId === "string" &&
      typeof serverName === "string" &&
      (this.engine.id !== "v3" || (this.sessions.has(request.sessionId) && !!this.options.agent)) &&
      this.sessionMcpEntries.get(request.sessionId)?.some((entry) => entry.name === serverName)
    ) {
      this.sendResponse(id, ACPClient.selectPermissionDecision(request, "allow_once", this.engine.permissionOptionAllowed))
      return
    }

    if (this.options.onPermission) {
      if (this.engine.id !== "v3") {
        this.sendResponse(id, this.options.onPermission(request))
        return
      }
      let decision: PermissionDecision | undefined
      try { decision = this.options.onPermission(request) } catch {}
      const outcome = decision?.outcome
      const offered = outcome?.outcome === "selected"
        ? options!.find(option => (option.optionId ?? option.id) === outcome.optionId) : undefined
      const kind = offered?.kind ?? offered?.optionId ?? offered?.id
      this.sendResponse(id, offered && this.engine.permissionOptionAllowed(offered) && kind === "reject_once"
        ? decision : { outcome: { outcome: "cancelled" } })
    } else {
      const desiredKind = this.options.agent || this.engine.id === "v3" ? "reject_once" : "allow_once"
      this.sendResponse(id, ACPClient.selectPermissionDecision(request, desiredKind, this.engine.permissionOptionAllowed))
    }
  }

  // ACP replies must select an offered option; an unavailable choice is cancelled.
  private static selectPermissionDecision(
    request: unknown,
    desiredKind: "allow_once" | "reject_once",
    allowed: (option: PermissionOption) => boolean,
  ): PermissionDecision {
    if (typeof request === "object" && request !== null && !Array.isArray(request)) {
      const options = (request as { options?: unknown }).options
      if (Array.isArray(options)) {
        for (const option of options) {
          if (typeof option !== "object" || option === null || Array.isArray(option)) continue
          const optionId = option.optionId ?? option.id
          if (typeof optionId !== "string") continue
          const kind = option.kind !== undefined ? option.kind : optionId
          if (kind === desiredKind && allowed(option)) {
            return { outcome: { outcome: "selected", optionId } }
          }
        }
      }
    }
    return { outcome: { outcome: "cancelled" } }
  }

  private handleNotification(msg: JsonRpcNotification): void {
    const params = (msg.params ?? {}) as Record<string, unknown>
    if (this.engine.scopedTools && typeof params.sessionId === "string" &&
      !this.sessions.has(params.sessionId) && !this.loadingSessions.has(params.sessionId)) {
      // Retain at most 128 updates through response processing and registration; overflow refuses creation.
      // Outside a creation transaction, unknown and retired IDs cannot create session state.
      if (this.newSessionCreations.size > 0) {
        if (this.newSessionNotifications.length < 128) this.newSessionNotifications.push(msg)
        else this.newSessionNotificationOverflow = true
      }
      return
    }
    const mapped = this.engine.mapNotification?.(msg.method, params)
    if (mapped) {
      const sessionId = mapped.sessionId
      if (mapped.kind === "malformed") {
        this.containNotificationFailure(msg)
        return
      }
      if (mapped.kind === "bridgeStatus") {
        const own = this.sessionMcpEntries.get(sessionId) ?? []
        if (mapped.servers.some(server => own.some(entry => entry.name === server.name) && ["failed", "disconnected", "error", "stopped"].includes(server.status))) this.failBridge(sessionId)
      }
      if (mapped.kind === "modeNotFound") {
        if (!this.options.agent) return
        if (typeof mapped.requestedAgent === "string" && mapped.requestedAgent !== this.getAgentName() &&
          (this.modeRestorations.has(sessionId) || this.loadedSessions.has(sessionId))) return
        this.failSessionMode(sessionId)
        return
      }
      if (mapped.kind === "config") {
        const mode = mapped.configOptions.find((option) => option.id === "mode")
        if (mode && !this.recordSessionMode(sessionId, mode.currentValue)) return
        if (this.modeErrors.has(sessionId)) return
        this.configUpdates.set(sessionId, mapped.configOptions)
        const session = this.sessions.get(sessionId)
        if (session && !this.loadingSessions.has(sessionId)) {
          session.configOptions = mapped.configOptions
          this.engine.config!.updateSession(session)
        }
        for (const listener of this.configListeners.get(sessionId) ?? []) listener()
      }
      if (mapped.kind === "mode" && !this.recordSessionMode(sessionId, mapped.modeId)) return
      if (mapped.kind === "tools") {
        this.sessionToolTags.set(sessionId, mapped.tags)
        if (!this.modeRestorations.has(sessionId) && !this.validateSessionTools(sessionId)) return
        this.sessionTools.set(sessionId, mapped.tools)
        this.availableTools = [...this.sessionTools.values()].flat()
        for (const listener of this.toolsReadyListeners) listener(mapped.tools, sessionId)
        return
      }
      if (mapped.kind === "usage") {
        if (mapped.metering) this.sessionUsage.set(sessionId, mapped.metering)
      } else if (mapped.kind === "context") {
        this.instructionDelivery.recordUsage(sessionId, mapped.percentage)
        this.metadata.set(sessionId, { ...this.metadata.get(sessionId), sessionId, contextUsagePercentage: mapped.percentage, ...(mapped.contextWindow ? { contextWindow: mapped.contextWindow } : {}) })
      } else if (mapped.kind === "turn" && !mapped.replay && !this.loadingSessions.has(sessionId) && this.promptTokens.has(sessionId)) {
        this.metadata.set(sessionId, { ...this.metadata.get(sessionId), sessionId, ...mapped.metadata })
      }
    }

    switch (msg.method) {
      case "session/update":
        this.handleSessionUpdate(params)
        break

      case "_kiro.dev/metadata":
        if (this.engine.id === "v2") this.handleMetadata(params)
        break

      case "_kiro.dev/session/update":
        this.handleSessionUpdate(params)
        break

      case "_kiro.dev/compaction/status":
      case "_kiro.dev/clear/status":
        this.handleHistoryStatus(msg.method, params)
        this.options.onExtension?.(msg.method, params)
        break

      case "_kiro.dev/commands/available": {
        if (this.engine.id === "v3") break
        const tools = (Array.isArray(params.tools) ? params.tools : []) as AvailableTool[]
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined
        this.availableTools = tools
        if (sessionId) this.sessionTools.set(sessionId, tools)
        for (const listener of this.toolsReadyListeners) {
          listener(tools, sessionId)
        }
        break
      }

      default:
        this.options.onExtension?.(msg.method, params)
        break
    }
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
    if (sessionId && this.modeErrors.has(sessionId)) return
    const replay = (update._meta as { kiro?: { replay?: unknown } } | undefined)?.kiro?.replay
    if (this.engine.id === "v3" && (replay === true || (sessionId && this.loadingSessions.has(sessionId)))) return
    if (this.engine.isInternalToolCall?.(update)) return

    const injected = steeringInjectedContent(update)
    if (sessionId && injected !== undefined) {
      for (const listener of this.steeringListeners) listener(sessionId, injected)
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
      callback?.(update)
    }

    if (sessionId) {
      this.options.onUpdate?.(sessionId, update)
    }
  }

  private handleMetadata(params: Record<string, unknown>): void {
    const sessionId = params.sessionId as string | undefined
    if (!sessionId) return

    this.instructionDelivery.recordUsage(sessionId, params.contextUsagePercentage as number | undefined)
    this.metadata.set(sessionId, {
      sessionId,
      contextUsagePercentage: params.contextUsagePercentage as number | undefined,
      meteringUsage: params.meteringUsage as SessionMetadata["meteringUsage"],
      turnDurationMs: params.turnDurationMs as number | undefined,
    })
  }
}

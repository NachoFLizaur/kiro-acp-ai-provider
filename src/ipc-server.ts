// ---------------------------------------------------------------------------
// IPC Server — HTTP server for tool call synchronization with MCP bridge
// ---------------------------------------------------------------------------
//
// Protocol:
//   POST /tool/pending  — MCP bridge registers a tool call, response held open
//   POST /tool/result   — Adapter sends tool result, unblocks held response
//   POST /tool/cancel   — Rejects a pending tool call
//   GET  /health        — Health check
// ---------------------------------------------------------------------------

import * as http from "node:http"
import type * as net from "node:net"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { LaneRouter } from "./lane-router"
import { RESULT_CHARS } from "./tool-result-pager"
import { deriveToolTimeLimits } from "./tool-time-limit"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PendingToolCall {
  callId: string
  toolName: string
  args: Record<string, unknown>
  laneId?: string
  laneGeneration?: string
}

/** Content block for IPC transport — text or image. */
export interface IPCContentBlock {
  type: "text" | "image"
  text?: string
  data?: string      // base64 for images
  mimeType?: string  // e.g., "image/png"
}

export interface ToolResultRequest {
  callId: string
  result: string
  isError?: boolean
  /** Structured content blocks (text + images). When present, takes precedence over `result`. */
  content?: IPCContentBlock[]
}

export interface ToolExecuteResponse {
  status: "success" | "error" | "ok"
  result?: string
  error?: string
  code?: string
  /** Structured content blocks (text + images). When present, MCP bridge should use these. */
  content?: IPCContentBlock[]
}

export interface IPCServerOptions {
  /** @internal Registered v3 ownership, not peer identity, authorizes the bridge. */
  laneOwner?: (sessionId: string) => { serverName: string; laneId: string; generation: string } | undefined
  host?: string
  callMs?: number
  /** Recheck ownership before delivery so false or throw cancels instead of leaking results. */
  canDeliverResult?: (call: Pick<PendingToolCall, "callId" | "laneId" | "laneGeneration">) => boolean
  /** Observe newly retired call ids; subscribe before admitting host work. */
  onToolCallCancelled?: (callId: string) => void
  /** Share the existing bounded retirement cache across a client's IPC transport restarts. */
  retiredCallIds?: Set<string>
}

export interface IPCServer {
  /** Inspect one bridge without coupling unrelated sessions. */
  hasPendingLane?(laneId: string): boolean
  /** Omitting generation intentionally cancels all pending calls for this bridge. */
  cancelLane?(laneId: string, generation?: string): void
  /** Observe unmarked pending-request disconnects using their captured generation. */
  onLaneDisconnect?(listener: (laneId: string, generation?: string) => void): () => void
  start(): Promise<number>
  stop(): Promise<void>
  getPort(): number | null
  getSecret(): string
  getPendingCount(): number
  hasPendingCall(callId: string): boolean
  hasRetiredCall(callId: string): boolean
  retireCall(callId: string): void
  getRetiredCallIds(): readonly string[]
  getLaneRouter(): LaneRouter
  resolveToolResult(request: ToolResultRequest): void
  /** Ask before resolving a held call; true only once its original host result was written to the bridge. */
  resultWritten?(callId: string): Promise<boolean>
  cancelToolCall(callId: string): boolean
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/* Charge shared intake bytes before buffering on every route; over-limit uploads are destroyed.
   Completion or failure releases intake charges before the held response. */
function readBody(req: http.IncomingMessage, intake: { bytes: number }): Promise<string>
function readBody<T>(req: http.IncomingMessage, intake: { bytes: number }, decode: (raw: string) => T): Promise<T>
function readBody(
  req: http.IncomingMessage,
  intake: { bytes: number },
  decode: (raw: string) => unknown = raw => raw
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let settled = false
    const chunks: Buffer[] = []
    let totalSize = 0
    const cleanup = () => {
      req.off("data", onData)
      req.off("end", onEnd)
      req.off("error", onError)
      req.off("aborted", onAborted)
      req.off("close", onClose)
      chunks.length = 0
      intake.bytes -= totalSize
      totalSize = 0
    }
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const onData = (chunk: Buffer) => {
      if (totalSize + chunk.length > MAX_BODY_SIZE || intake.bytes + chunk.length > MAX_BODY_INTAKE) {
        fail(new Error("PAYLOAD_TOO_LARGE"))
        req.destroy()
        return
      }
      totalSize += chunk.length
      intake.bytes += chunk.length
      chunks.push(chunk)
    }
    const onEnd = () => {
      if (settled) return
      settled = true
      try { resolve(decode(Buffer.concat(chunks).toString("utf-8"))) }
      catch (error) { reject(error) }
      finally { cleanup() }
    }
    const onError = (error: Error) => fail(error)
    const onAborted = () => fail(new Error("Request body aborted"))
    const onClose = () => { if (!req.complete) fail(new Error("Request body closed")) }
    req.on("data", onData)
    req.on("end", onEnd)
    req.on("error", onError)
    req.on("aborted", onAborted)
    req.on("close", onClose)
  })
}

function readPendingBody(req: http.IncomingMessage, intake: { bytes: number }): Promise<Partial<PendingToolCall>> {
  return readBody(req, intake, raw => {
    const body = JSON.parse(raw)
    return { callId: body.callId, toolName: body.toolName, args: body.args,
      ...(typeof body.laneId === "string" ? { laneId: body.laneId } : {}),
      ...(typeof body.laneGeneration === "string" ? { laneGeneration: body.laneGeneration } : {}) }
  })
}

function respond(res: http.ServerResponse, statusCode: number, body: unknown): void {
  const json = JSON.stringify(body)
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(json),
  })
  // Some runtimes emit "finish" while bytes are still queued, so end only after the flush.
  if (res.write(json)) res.end()
  else res.once("drain", () => res.end())
}

// Keep one character more than the bridge stores, so its pager still reports the truncation.
function limitResultText(request: ToolResultRequest): ToolResultRequest {
  if (request.content?.some(block => block.type !== "text")) return request
  let remaining = RESULT_CHARS + 1
  const content = request.content?.flatMap(block => {
    if (!remaining) return []
    const text = block.text?.slice(0, remaining)
    remaining -= text?.length ?? 0
    return { ...block, text }
  })
  return { ...request, result: request.result?.slice(0, RESULT_CHARS + 1), ...(content ? { content } : {}) }
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

interface PendingCallEntry {
  laneId?: string
  laneGeneration?: string
  resolve: (result: ToolExecuteResponse) => void
  reject: (error: Error) => void
  toolName: string
  timer: ReturnType<typeof setTimeout>
  hostResult?: ToolExecuteResponse
  written?: Promise<boolean>
  settleWritten?: (written: boolean) => void
}

const MAX_BODY_SIZE = 10 * 1024 * 1024 // 10 MB
const MAX_BODY_INTAKE = 64 * 1024 * 1024
const MAX_PENDING_CALLS = 1_000
const STOP_LIMIT_MS = 1_000
const MAX_RETIRED_CALL_IDS = 1_000
const CANCELLED_RESULT: ToolExecuteResponse = {
  status: "error",
  code: "TOOL_CANCELLED",
  error: "Tool execution was cancelled"
}

class IPCServerImpl implements IPCServer {
  private server: http.Server | null = null
  private closing?: Promise<void>
  private port: number | null = null
  private readonly host: string
  private readonly callMs: number
  private startTime: number = 0
  private readonly pendingCalls = new Map<string, PendingCallEntry>()
  private readonly bodyIntake = { bytes: 0 }
  private readonly retiredCallIds: Set<string>
  private readonly completedCallIds = new Set<string>()
  private readonly laneRouter: LaneRouter
  private readonly secret: string
  private readonly canDeliverResult: IPCServerOptions["canDeliverResult"]
  private readonly onToolCallCancelled: IPCServerOptions["onToolCallCancelled"]
  private readonly disconnectListeners = new Set<(laneId: string, generation?: string) => void>()

  constructor(options: IPCServerOptions = {}) {
    this.laneRouter = new LaneRouter(call => this.cancelToolCall(call.callId), options.laneOwner, call => {
      const pending = this.pendingCalls.get(call.callId)
      return pending !== undefined &&
        pending.laneId === call.laneId &&
        pending.laneGeneration === call.laneGeneration &&
        this.callAllowed(call.callId, pending)
    }, call => { this.cancelToolCall(call.callId) })
    this.host = options.host ?? "127.0.0.1"
    this.callMs = options.callMs ?? deriveToolTimeLimits().callMs
    this.secret = randomBytes(32).toString("hex")
    this.canDeliverResult = options.canDeliverResult
    this.onToolCallCancelled = options.onToolCallCancelled
    this.retiredCallIds = options.retiredCallIds ?? new Set<string>()
  }

  onLaneDisconnect(listener: (laneId: string, generation?: string) => void): () => void {
    this.disconnectListeners.add(listener)
    return () => { this.disconnectListeners.delete(listener) }
  }

  cancelLane(laneId: string, generation?: string): void {
    for (const [id, call] of this.pendingCalls) {
      if (call.laneId === laneId && (generation === undefined || call.laneGeneration === generation))
        this.cancelToolCall(id)
    }
    if (!this.canDeliverResult || generation !== undefined || this.laneRouter.getLaneGeneration(laneId) !== undefined)
      this.laneRouter.cancel(laneId, generation)
  }

  async start(): Promise<number> {
    if (this.server) {
      throw new Error("IPC server is already running")
    }

    this.startTime = Date.now()
    const server = this.server = http.createServer((req, res) => {
      this.handleRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          if (err instanceof Error && err.message === "PAYLOAD_TOO_LARGE") {
            respond(res, 413, { error: "Payload too large" })
          } else {
            respond(res, 500, { error: "Internal server error" })
          }
        }
      })
    })

    return new Promise<number>((resolve, reject) => {
      server.listen(0, this.host, () => {
        // stop() cannot close a server whose listen is still under way.
        if (this.server !== server) { server.close(); reject(new Error("IPC server was stopped")); return }
        const addr = server.address() as net.AddressInfo
        this.port = addr.port
        resolve(this.port)
      })
      server.on("error", reject)
    })
  }

  async stop(): Promise<void> {
    if (this.canDeliverResult) for (const id of this.pendingCalls.keys()) this.cancelToolCall(id)
    for (const [callId, entry] of this.pendingCalls) {
      clearTimeout(entry.timer)
      this.retireCall(callId)
      entry.resolve({
        status: "error",
        error: "IPC server shutting down",
        code: "SERVER_SHUTDOWN",
      })
    }
    this.pendingCalls.clear()
    if (!this.canDeliverResult) this.retiredCallIds.clear()
    this.laneRouter.clear()
    this.disconnectListeners.clear()

    if (this.server) await (this.closing ??= this.close(this.server))
  }

  private async close(server: http.Server): Promise<void> {
    // Resolving pending calls resumes their handlers in the next microtask.
    // Let respond() end the SERVER_SHUTDOWN responses before dropping sockets.
    await Promise.resolve()
    await new Promise<void>((resolve) => {
      // A frozen bridge can keep its connection open, and some runtimes then never report the close.
      const timer = setTimeout(resolve, STOP_LIMIT_MS)
      timer.unref?.()
      server.close(() => { clearTimeout(timer); resolve() })
      server.closeIdleConnections?.()
      server.closeAllConnections?.()
    })
    this.closing = undefined
    if (this.server !== server) return
    this.server = null
    this.port = null
  }

  getPort(): number | null {
    return this.port
  }

  getSecret(): string {
    return this.secret
  }

  getPendingCount(): number {
    return this.pendingCalls.size
  }

  hasPendingLane(laneId: string): boolean {
    for (const call of this.pendingCalls.values()) if (call.laneId === laneId) return true
    return false
  }

  hasPendingCall(callId: string): boolean {
    return this.pendingCalls.has(callId)
  }

  hasRetiredCall(callId: string): boolean {
    return this.retiredCallIds.has(callId)
  }

  retireCall(callId: string): void {
    // A cancellation can cross with the result of a call that has already finished.
    if (this.completedCallIds.has(callId)) return
    const first = !this.retiredCallIds.has(callId)
    this.retiredCallIds.add(callId)
    if (this.retiredCallIds.size > MAX_RETIRED_CALL_IDS) {
      this.retiredCallIds.delete(this.retiredCallIds.values().next().value!)
    }
    if (first) { try { this.onToolCallCancelled?.(callId) } catch {} }
  }

  getRetiredCallIds(): readonly string[] {
    return [...this.retiredCallIds]
  }

  getLaneRouter(): LaneRouter {
    return this.laneRouter
  }

  resolveToolResult(request: ToolResultRequest): void {
    const { callId, result, isError, content } = this.canDeliverResult ? limitResultText(request) : request
    const pending = this.pendingCalls.get(callId)
    if (!pending) return

    clearTimeout(pending.timer)
    this.pendingCalls.delete(callId)
    this.laneRouter.withdraw(callId)

    const response: ToolExecuteResponse = {
      status: isError ? "error" : "success",
      ...(isError ? { error: result } : { result }),
      ...(content ? { content } : {}),
    }
    pending.hostResult = response
    pending.resolve(this.admitResult(callId, pending, response))
  }

  resultWritten(callId: string): Promise<boolean> {
    const pending = this.pendingCalls.get(callId)
    if (!pending) return Promise.resolve(false)
    return pending.written ??= new Promise(resolve => { pending.settleWritten = resolve })
  }

  // Recheck ownership and retirement at each boundary so refusal always strips host content.
  private callAllowed(callId: string, call: Pick<PendingCallEntry, "laneId" | "laneGeneration">): boolean {
    if (!this.canDeliverResult) return true
    if (this.hasRetiredCall(callId) || this.laneRouter.isCancelled(call)) return false
    try { return this.canDeliverResult({ callId, laneId: call.laneId, laneGeneration: call.laneGeneration }) === true }
    catch { return false }
  }

  private admitResult(
    callId: string,
    call: Pick<PendingCallEntry, "laneId" | "laneGeneration">,
    result: ToolExecuteResponse
  ): ToolExecuteResponse {
    if (this.callAllowed(callId, call)) return result
    this.retireCall(callId)
    return CANCELLED_RESULT
  }

  // -------------------------------------------------------------------------
  // Request routing
  // -------------------------------------------------------------------------

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    // Health endpoint is unauthenticated
    if (req.method === "GET" && req.url === "/health") {
      return this.handleHealth(res)
    }

    // Validate Bearer token on all other endpoints (timing-safe comparison)
    const authHeader = req.headers.authorization
    const expected = `Bearer ${this.secret}`
    if (
      !authHeader ||
      authHeader.length !== expected.length ||
      !timingSafeEqual(Buffer.from(authHeader), Buffer.from(expected))
    ) {
      respond(res, 401, { error: "Unauthorized" })
      return
    }

    if (req.method === "POST" && req.url === "/tool/pending") {
      return this.handleToolPending(req, res)
    }
    if (req.method === "POST" && req.url === "/tool/result") {
      return this.handleToolResult(req, res)
    }
    if (req.method === "POST" && req.url === "/tool/cancel") {
      return this.handleToolCancel(req, res)
    }

    respond(res, 404, { error: "Not found" })
  }

  // -------------------------------------------------------------------------
  // GET /health
  // -------------------------------------------------------------------------

  private handleHealth(res: http.ServerResponse): void {
    respond(res, 200, {
      status: "ok",
      uptime: Date.now() - this.startTime,
      pendingCalls: this.pendingCalls.size,
    })
  }

  // -------------------------------------------------------------------------
  // POST /tool/pending — Hold-and-wait pattern
  // -------------------------------------------------------------------------

  private async handleToolPending(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    let body: {
      callId?: string; toolName?: string; args?: Record<string, unknown>; laneId?: string; laneGeneration?: string
    }
    try {
      body = await readPendingBody(req, this.bodyIntake)
    } catch {
      respond(res, 400, {
        status: "error",
        error: "Invalid JSON in request body",
        code: "INVALID_REQUEST",
      })
      return
    }

    if (!body.callId || !body.toolName) {
      respond(res, 400, {
        status: "error",
        error: "Missing required fields: callId and toolName",
        code: "INVALID_REQUEST",
      })
      return
    }

    const { callId, toolName } = body
    if (this.canDeliverResult && (typeof callId !== "string" || typeof toolName !== "string")) {
      respond(res, 400, { status: "error", error: "Invalid call identity", code: "INVALID_REQUEST" })
      return
    }
    if (!this.callAllowed(callId, body)) {
      this.retireCall(callId)
      respond(res, 200, CANCELLED_RESULT)
      return
    }
    if (this.canDeliverResult && this.pendingCalls.has(callId)) {
      this.cancelToolCall(callId)
      respond(res, 200, CANCELLED_RESULT)
      return
    }

    // Reject if too many pending calls (Fix 5: prevent resource exhaustion)
    if (this.pendingCalls.size >= MAX_PENDING_CALLS) {
      respond(res, 503, {
        status: "error",
        error: "Too many pending tool calls",
        code: "TOO_MANY_PENDING",
      })
      return
    }

    const pendingCall: PendingToolCall = {
      callId,
      toolName,
      args: body.args ?? {},
      ...(typeof body.laneId === "string" ? { laneId: body.laneId } : {}),
      ...(typeof body.laneGeneration === "string" ? { laneGeneration: body.laneGeneration } : {}),
    }
    body.args = undefined
    if (!this.laneRouter.admit(pendingCall)) {
      respond(res, 503, {
        status: "error",
        error: "Pending tool call exceeds the admission limits",
        code: "PENDING_ARGUMENT_LIMIT"
      })
      return
    }

    let entry!: PendingCallEntry, timedOut = false
    const limit = this.callMs % 60_000 === 0
      ? `${this.callMs / 60_000}-minute`
      : this.callMs < 1_000 ? `${this.callMs}-millisecond` : `${this.callMs / 1_000}-second`
    const resultPromise = new Promise<ToolExecuteResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingCalls.get(callId) !== entry) return
        this.pendingCalls.delete(callId)
        this.laneRouter.withdraw(callId)
        this.retireCall(callId)
        timedOut = true
        resolve({
          status: "error",
          error: `Tool "${toolName}" did not finish within the ${limit} tool time limit (mcpTimeout)`,
          code: "TOOL_TIMEOUT",
        })
      }, this.callMs)

      entry = { resolve, reject, toolName, timer, laneId: typeof body.laneId === "string" ? body.laneId : undefined,
        laneGeneration: typeof body.laneGeneration === "string" ? body.laneGeneration : undefined }
      this.pendingCalls.set(callId, entry)
    })

    const release = (): void => {
      if (this.pendingCalls.get(callId) !== entry) return
      clearTimeout(entry.timer)
      this.pendingCalls.delete(callId)
      this.laneRouter.withdraw(callId)
      this.retireCall(callId)
      entry.resolve({ status: "error", code: "TOOL_CANCELLED", error: "Bridge request closed" })
      if (entry.laneId) for (const listener of [...this.disconnectListeners]) {
        try { listener(entry.laneId, entry.laneGeneration) } catch {}
      }
    }
    res.once("close", release)

    if (res.destroyed || req.socket.destroyed) release()
    else this.laneRouter.route(pendingCall)

    const result = await resultPromise
    res.off("close", release)
    if (res.destroyed || req.socket.destroyed) { entry.settleWritten?.(false); return }
    const response = timedOut ? result : this.admitResult(callId, entry, result)
    // A write that fails on a closed connection also emits "finish".
    const intact = () => !req.socket.destroyed && !req.socket.errored
    res.once("finish", () => {
      const written = response === entry.hostResult && intact()
      if (written) this.completedCallIds.add(callId)
      if (this.completedCallIds.size > MAX_RETIRED_CALL_IDS)
        this.completedCallIds.delete(this.completedCallIds.values().next().value!)
      entry.settleWritten?.(written)
    })
    res.once("close", () => entry.settleWritten?.(false))
    respond(res, 200, response)
  }

  // -------------------------------------------------------------------------
  // POST /tool/result
  // -------------------------------------------------------------------------

  private async handleToolResult(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    let body: ToolResultRequest
    try {
      const raw = await readBody(req, this.bodyIntake)
      body = JSON.parse(raw) as ToolResultRequest
    } catch {
      respond(res, 400, {
        status: "error",
        error: "Invalid JSON in request body",
        code: "INVALID_REQUEST",
      })
      return
    }

    if (!body.callId) {
      respond(res, 400, {
        status: "error",
        error: "Missing required field: callId",
        code: "INVALID_REQUEST",
      })
      return
    }

    const pending = this.pendingCalls.get(body.callId)
    if (!pending) {
      respond(res, 404, {
        status: "error",
        error: `No pending call: ${body.callId}`,
        code: "NOT_FOUND",
      })
      return
    }

    this.resolveToolResult(body)

    respond(res, 200, { status: "ok" })
  }

  // -------------------------------------------------------------------------
  // POST /tool/cancel
  // -------------------------------------------------------------------------

  private async handleToolCancel(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    let body: { callId?: string; reason?: string; laneId?: string; laneGeneration?: string }
    try {
      const raw = await readBody(req, this.bodyIntake)
      body = JSON.parse(raw) as typeof body
    } catch {
      respond(res, 400, { error: "Invalid JSON in request body" })
      return
    }

    if (this.canDeliverResult ? typeof body?.callId !== "string" || !body.callId : !body.callId) {
      respond(res, 400, { error: "Missing required field: callId" })
      return
    }

    const callId = body.callId!
    const pending = this.pendingCalls.get(callId)
    if (typeof callId === "string" && (body.reason === "mcp-cancelled" || body.reason === "bridge-closed"))
      this.retireCall(callId)
    const cancelled = this.cancelToolCall(callId)
    if (body.reason === "bridge-closed") {
      const laneId = pending?.laneId ?? body.laneId, generation = pending?.laneGeneration ?? body.laneGeneration
      if (typeof laneId === "string") for (const listener of [...this.disconnectListeners]) {
        try { listener(laneId, typeof generation === "string" ? generation : undefined) } catch {}
      }
    }
    respond(res, 200, { status: "ok", cancelled })
  }

  cancelToolCall(callId: string): boolean {
    const pending = this.pendingCalls.get(callId)
    if (!pending) return false
    clearTimeout(pending.timer)
    this.pendingCalls.delete(callId)
    this.laneRouter.withdraw(callId)
    this.retireCall(callId)
    pending.resolve({
      status: "error",
      error: "Tool execution was cancelled",
      code: "TOOL_CANCELLED",
    })
    return true
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createIPCServer(options: IPCServerOptions = {}): IPCServer {
  return new IPCServerImpl(options)
}

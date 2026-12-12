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
import { deriveToolTimeLimits } from "./tool-time-limit"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PendingToolCall {
  callId: string
  toolName: string
  args: Record<string, unknown>
  laneId?: string
  /** Tools-file generation captured before IPC dispatch. @since 3.4.0 */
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
  host?: string
  callMs?: number
  /** Check call ownership at admission, success settlement and response write; false/throw cancels.
   * Omit to preserve legacy admission. */
  canDeliverResult?: (call: Pick<PendingToolCall, "callId" | "laneId" | "laneGeneration">) => boolean
}

export interface IPCServer {
  /** @internal */
  onLaneDisconnect?(listener: (laneId: string, generation?: string) => void): () => void
  /** Cancel pending calls for a disconnected bridge lane. */
  cancelLane?(laneId: string): void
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
  cancelToolCall(callId: string): boolean
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false
    const chunks: Buffer[] = []
    let totalSize = 0
    req.on("data", (chunk: Buffer) => {
      totalSize += chunk.length
      if (totalSize > MAX_BODY_SIZE) {
        if (!settled) { settled = true; reject(new Error("PAYLOAD_TOO_LARGE")) }
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => { if (!settled) { settled = true; resolve(Buffer.concat(chunks).toString("utf-8")) } })
    req.on("error", (err) => { if (!settled) { settled = true; reject(err) } })
  })
}

function respond(res: http.ServerResponse, statusCode: number, body: unknown): void {
  const json = JSON.stringify(body)
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(json),
  })
  res.end(json)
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
}

const MAX_BODY_SIZE = 10 * 1024 * 1024 // 10 MB
const MAX_PENDING_CALLS = 1_000
const MAX_RETIRED_CALL_IDS = 1_000

class IPCServerImpl implements IPCServer {
  private readonly disconnectListeners = new Set<(laneId: string, generation?: string) => void>()
  onLaneDisconnect(listener: (laneId: string, generation?: string) => void): () => void {
    this.disconnectListeners.add(listener)
    return () => { this.disconnectListeners.delete(listener) }
  }
  cancelLane(laneId: string): void {
    for (const [id, call] of this.pendingCalls) if (call.laneId === laneId) this.cancelToolCall(id)
    this.laneRouter.cancel(laneId)
  }
  private server: http.Server | null = null
  private port: number | null = null
  private readonly host: string
  private readonly callMs: number
  private readonly canDeliverResult: IPCServerOptions["canDeliverResult"]
  private startTime: number = 0
  private readonly pendingCalls = new Map<string, PendingCallEntry>()
  private readonly retiredCallIds = new Set<string>()
  private readonly laneRouter = new LaneRouter((call) => this.cancelToolCall(call.callId))
  private readonly secret: string

  constructor(options: IPCServerOptions = {}) {
    this.host = options.host ?? "127.0.0.1"
    this.callMs = options.callMs ?? deriveToolTimeLimits().callMs
    this.canDeliverResult = options.canDeliverResult
    this.secret = randomBytes(32).toString("hex")
  }

  async start(): Promise<number> {
    if (this.server) {
      throw new Error("IPC server is already running")
    }

    this.startTime = Date.now()
    this.server = http.createServer((req, res) => {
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
      this.server!.listen(0, this.host, () => {
        const addr = this.server!.address() as net.AddressInfo
        this.port = addr.port
        resolve(this.port)
      })
      this.server!.on("error", reject)
    })
  }

  async stop(): Promise<void> {
    for (const [callId, entry] of this.pendingCalls) {
      clearTimeout(entry.timer)
      entry.resolve({
        status: "error",
        error: "IPC server shutting down",
        code: "SERVER_SHUTDOWN",
      })
    }
    this.pendingCalls.clear()
    this.retiredCallIds.clear()
    this.laneRouter.clear()
    this.disconnectListeners.clear()

    if (this.server) {
      // Resolving pending calls resumes their handlers in the next microtask.
      // Let respond() end the SERVER_SHUTDOWN responses before dropping sockets.
      await Promise.resolve()
      await new Promise<void>((resolve) => {
        this.server!.close(() => resolve())
        this.server!.closeIdleConnections?.()
        this.server!.closeAllConnections?.()
      })
      this.server = null
      this.port = null
    }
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

  hasPendingCall(callId: string): boolean {
    return this.pendingCalls.has(callId)
  }

  hasRetiredCall(callId: string): boolean {
    return this.retiredCallIds.has(callId)
  }

  retireCall(callId: string): void {
    this.retiredCallIds.add(callId)
    if (this.retiredCallIds.size > MAX_RETIRED_CALL_IDS) {
      this.retiredCallIds.delete(this.retiredCallIds.values().next().value!)
    }
  }

  getRetiredCallIds(): readonly string[] {
    return [...this.retiredCallIds]
  }

  getLaneRouter(): LaneRouter {
    return this.laneRouter
  }

  resolveToolResult(request: ToolResultRequest): void {
    const { callId, result, isError, content } = request
    const pending = this.pendingCalls.get(callId)
    if (!pending) return
    if (!isError && !this.callAllowed(callId, pending)) {
      this.cancelToolCall(callId)
      return
    }

    clearTimeout(pending.timer)
    this.pendingCalls.delete(callId)
    this.laneRouter.withdraw(callId)

    pending.resolve({
      status: isError ? "error" : "success",
      ...(isError ? { error: result } : { result }),
      ...(content ? { content } : {}),
    })
  }

  private callAllowed(callId: string, pending: Pick<PendingCallEntry, "laneId" | "laneGeneration">): boolean {
    if (!this.canDeliverResult) return true
    try { return this.canDeliverResult({ callId, laneId: pending.laneId, laneGeneration: pending.laneGeneration }) === true }
    catch { return false }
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
    let body: { callId?: string; toolName?: string; args?: Record<string, unknown>; laneId?: string; laneGeneration?: string }
    try {
      const raw = await readBody(req)
      body = JSON.parse(raw) as typeof body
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

    const { callId, toolName, args = {} } = body
    if ((typeof body.laneGeneration === "string" || this.disconnectListeners.size > 0) && this.hasRetiredCall(callId)) {
      respond(res, 200, { status: "error", code: "TOOL_CANCELLED", error: "Tool execution was cancelled" })
      return
    }
    if (!this.callAllowed(callId, body)) {
      this.retireCall(callId)
      respond(res, 200, { status: "error", code: "TOOL_CANCELLED", error: "Tool execution was cancelled" })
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

    let entry!: PendingCallEntry
    const limit = this.callMs % 60_000 === 0
      ? `${this.callMs / 60_000}-minute`
      : this.callMs < 1_000 ? `${this.callMs}-millisecond` : `${this.callMs / 1_000}-second`
    const resultPromise = new Promise<ToolExecuteResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingCalls.get(callId) !== entry) return
        this.pendingCalls.delete(callId)
        this.laneRouter.withdraw(callId)
        this.retireCall(callId)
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
      // Marked cancellation removes the entry before close; only an unmarked pending disconnect signals death.
      // The captured generation lets the owner reject an old turn's signal before failing a reusable lane.
      if (entry.laneId) for (const listener of this.disconnectListeners) {
        try { listener(entry.laneId, entry.laneGeneration) } catch {}
      }
    }
    res.once("close", release)

    const pendingCall: PendingToolCall = { callId, toolName, args,
      ...(typeof body.laneId === "string" ? { laneId: body.laneId } : {}),
      ...(typeof body.laneGeneration === "string" ? { laneGeneration: body.laneGeneration } : {}),
    }
    if (res.destroyed || req.socket.destroyed) release()
    else this.laneRouter.route(pendingCall)

    const result = await resultPromise
    res.off("close", release)
    if (!res.destroyed && !req.socket.destroyed) {
      if (result.status === "success" && !this.callAllowed(callId, entry)) {
        this.retireCall(callId)
        respond(res, 200, { status: "error", code: "TOOL_CANCELLED", error: "Tool execution was cancelled" })
      } else respond(res, 200, result)
    }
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
      const raw = await readBody(req)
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
    let body: { callId?: string; reason?: string }
    try {
      const raw = await readBody(req)
      body = JSON.parse(raw) as typeof body
    } catch {
      respond(res, 400, { error: "Invalid JSON in request body" })
      return
    }

    if (typeof body?.callId !== "string" || body.callId.length === 0) {
      respond(res, 400, { error: "Missing required field: callId" })
      return
    }

    if (body.reason === "mcp-cancelled") this.retireCall(body.callId)
    respond(res, 200, { status: "ok", cancelled: this.cancelToolCall(body.callId) })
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

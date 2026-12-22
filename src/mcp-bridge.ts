// ---------------------------------------------------------------------------
// MCP Bridge Server — Standalone script spawned by kiro-cli
// ---------------------------------------------------------------------------
//
// Usage: node mcp-bridge.mjs --tools /path/to/tools.json [--cwd /path]
//
// Reads tool definitions from a JSON file and serves them via MCP protocol
// over newline-delimited JSON-RPC on stdio. All tool calls are delegated
// to the harness via IPC — the bridge does NOT execute tools locally.
// ---------------------------------------------------------------------------

import { createInterface } from "node:readline"
import * as fs from "node:fs"
import * as http from "node:http"
import { randomBytes } from "node:crypto"
import { ToolResultPager, PAGE_CHARS } from "./tool-result-pager"
import { isDeepStrictEqual } from "node:util"
import { basename, dirname } from "node:path"
import type { MCPToolDefinition, MCPToolsFile } from "./mcp-bridge-tools"
import type { ToolExecuteResponse } from "./ipc-server"
import { deriveToolTimeLimits } from "./tool-time-limit"
import { parseBridgeOptions } from "./mcp-bridge-options"

// Per-process unique prefix to avoid callId collisions across bridge processes
const BRIDGE_ID = randomBytes(4).toString("hex")

// Monotonic counter — kiro-cli's request IDs reset per session so they're
// unsafe as callIds for concurrent sessions
let globalCallCounter = 0

// ---------------------------------------------------------------------------
// JSON-RPC types
// ---------------------------------------------------------------------------

interface JsonRpcRequest {
  jsonrpc: "2.0"
  id: number | string
  method: string
  params?: unknown
}

interface JsonRpcNotification {
  jsonrpc: "2.0"
  method: string
  params?: unknown
}

type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification

interface JsonRpcResponse {
  jsonrpc: "2.0"
  id: number | string
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

// ---------------------------------------------------------------------------
// MCP protocol types
// ---------------------------------------------------------------------------

interface MCPContentBlock {
  type: "text" | "image"
  text?: string      // for type: "text"
  data?: string      // base64 for type: "image"
  mimeType?: string  // for type: "image"
}

interface MCPToolResult {
  content: MCPContentBlock[]
  isError?: boolean
}

// ---------------------------------------------------------------------------
// Logging (stderr only)
// ---------------------------------------------------------------------------

function log(level: "debug" | "info" | "warn" | "error", ...args: unknown[]): void {
  const prefix = `[mcp-bridge][${level}]`
  process.stderr.write(`${prefix} ${args.map(String).join(" ")}\n`)
}

// ---------------------------------------------------------------------------
// Tool file loading
// ---------------------------------------------------------------------------

function loadToolsFile(toolsPath: string): MCPToolsFile {
  try {
    const raw = fs.readFileSync(toolsPath, "utf-8")
    const parsed = JSON.parse(raw) as MCPToolsFile
    if (!Array.isArray(parsed.tools)) {
      throw new Error("tools field must be an array")
    }
    log("info", `Loaded ${parsed.tools.length} tool(s) from ${toolsPath}`)
    return parsed
  } catch (err) {
    log("error", `Failed to load tools file: ${err}`)
    process.exit(1)
  }
}

// ---------------------------------------------------------------------------
// HTTP client for IPC delegation
// ---------------------------------------------------------------------------

function httpPost(
  url: string,
  body: unknown,
  timeoutMs: number,
  authToken?: string,
  signal?: AbortSignal
): Promise<ToolExecuteResponse> {
  const MAX_RESPONSE_SIZE = 10 * 1024 * 1024 // 10 MB
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const parsed = new URL(url)

    const headers: Record<string, string | number> = {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(data),
    }
    if (authToken) {
      headers["Authorization"] = `Bearer ${authToken}`
    }

    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname,
        method: "POST",
        headers,
        timeout: timeoutMs,
        signal,
      },
      (res) => {
        let settled = false
        const chunks: Buffer[] = []
        let size = 0
        res.on("data", (chunk: Buffer) => {
          size += chunk.length
          if (size > MAX_RESPONSE_SIZE) {
            if (!settled) { settled = true; reject(new Error("Response too large")) }
            res.destroy()
            return
          }
          chunks.push(chunk)
        })
        res.on("end", () => {
          if (settled) return
          settled = true
          try {
            const responseData = Buffer.concat(chunks).toString()
            resolve(JSON.parse(responseData) as ToolExecuteResponse)
          } catch {
            reject(new Error("Invalid JSON response"))
          }
        })
        res.on("error", (err) => {
          if (!settled) { settled = true; reject(err) }
        })
      },
    )

    req.on("error", reject)
    req.on("timeout", () => {
      req.destroy()
      reject(new Error("HTTP request timed out"))
    })

    req.write(data)
    req.end()
  })
}

// ---------------------------------------------------------------------------
// MCP Server
// ---------------------------------------------------------------------------

interface BridgeFlight {
  cancelled: boolean
  cancel(reason?: "mcp-cancelled" | "bridge-closed"): Promise<void>
}

const CANCEL_MARKER_TIMEOUT_MS = 5000

class MCPBridgeServer {
  private readonly resultReader = `read_tool_result_${randomBytes(8).toString("hex")}`
  private readonly resultPager = new ToolResultPager(this.resultReader)
  private tools: MCPToolDefinition[]
  private readonly cwd: string
  private readonly toolsPath: string
  private ipcPort: number | undefined
  private ipcSecret: string | undefined
  private ipcHealthy = false
  private initialized = false
  private readonly inFlight = new Map<number | string, BridgeFlight>()
  private closing = false

  constructor(tools: MCPToolDefinition[], cwd: string, toolsPath: string, ipcPort?: number, ipcSecret?: string,
    private readonly timeoutMs = deriveToolTimeLimits().bridgeMs,
    private readonly refreshOnCall = false,
    private laneGeneration?: string
  ) {
    this.tools = tools
    this.cwd = cwd
    this.toolsPath = toolsPath
    this.ipcPort = ipcPort
    this.ipcSecret = ipcSecret
  }

  async handleMessage(msg: JsonRpcMessage): Promise<JsonRpcResponse | null> {
    if (!("id" in msg) || msg.id === undefined) {
      this.handleNotification(msg as JsonRpcNotification)
      return null
    }

    const request = msg as JsonRpcRequest

    try {
      switch (request.method) {
        case "initialize":
          return this.handleInitialize(request)
        case "tools/list":
          return this.handleToolsList(request)
        case "tools/call":
          return await this.handleToolsCall(request)
        case "ping":
          return { jsonrpc: "2.0", id: request.id, result: {} }
        default:
          return {
            jsonrpc: "2.0",
            id: request.id,
            error: {
              code: -32601,
              message: `Method not found: ${request.method}`,
            },
          }
      }
    } catch (err) {
      log("error", `Error handling ${request.method}:`, err)
      return {
        jsonrpc: "2.0",
        id: request.id,
        error: {
          code: -32603,
          message: "Internal error",
        },
      }
    }
  }

  private handleNotification(msg: JsonRpcNotification): void {
    switch (msg.method) {
      case "notifications/initialized":
        log("info", "Client sent initialized notification")
        break
      case "notifications/cancelled": {
        const requestId = (msg.params as { requestId?: unknown } | undefined)?.requestId
        if (typeof requestId === "string" || typeof requestId === "number") {
          void this.inFlight.get(requestId)?.cancel()
        }
        break
      }
      default:
        log("debug", `Ignoring notification: ${msg.method}`)
    }
  }

  private handleInitialize(request: JsonRpcRequest): JsonRpcResponse {
    this.initialized = true
    log("info", "Initialize request received")

    return {
      jsonrpc: "2.0",
      id: request.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: {
          tools: { listChanged: true },
        },
        serverInfo: {
          name: "mcp-bridge",
          version: "1.0.0",
        },
      },
    }
  }

  private handleToolsList(request: JsonRpcRequest): JsonRpcResponse {
    // Re-read from file to pick up dynamic tool changes
    try {
      const raw = fs.readFileSync(this.toolsPath, "utf-8")
      const parsed = JSON.parse(raw) as MCPToolsFile
      if (Array.isArray(parsed.tools)) {
        if (this.refreshOnCall) this.updateTools(parsed.tools, parsed.ipcPort, parsed.ipcSecret)
        else this.tools = parsed.tools
      }
      if (parsed.ipcPort !== undefined) {
        this.ipcPort = parsed.ipcPort
      }
      if (parsed.ipcSecret !== undefined) {
        this.ipcSecret = parsed.ipcSecret
      }
      if (this.refreshOnCall) {
        this.laneGeneration = typeof parsed.laneGeneration === "string" ? parsed.laneGeneration : undefined
        this.resultPager.setGeneration(this.laneGeneration)
      }
    } catch (err) {
      log("warn", `Failed to re-read tools file on tools/list: ${err}`)
    }

    return {
      jsonrpc: "2.0",
      id: request.id,
      result: {
        tools: [...this.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
        ...(this.refreshOnCall
          ? [
            {
              name: this.resultReader,
              description:
                "Read a retained page of this bridge's large tool result. IDs come from a previous result; pages are 1-based.",
              inputSchema: {
                type: "object",
                properties: { id: { type: "string" }, page: { type: "integer", minimum: 1 } },
                required: ["id", "page"]
              }
            }
          ]
          : [])
        ],
      },
    }
  }

  private async handleToolsCall(request: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    if (this.refreshOnCall && this.closing)
      return { jsonrpc: "2.0", id: request.id, error: { code: -32602, message: "Bridge is closing" } }
    const params = request.params as { name: string; arguments?: Record<string, unknown> } | undefined
    if (!params?.name) {
      return {
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32602, message: "Missing tool name in params" },
      }
    }

    // Refresh before dispatch so unreadable current definitions refuse persistent calls.
    if (this.refreshOnCall && !this.reloadToolsFile()) return {
      jsonrpc: "2.0", id: request.id, error: { code: -32602, message: "Current tool definitions are unavailable" },
    }

    const toolName = params.name
    const toolArgs = params.arguments ?? {}
    if (this.refreshOnCall && toolName === this.resultReader) {
      const result = this.resultPager.read(toolArgs.id, toolArgs.page)
      return {
        jsonrpc: "2.0",
        id: request.id,
        result: { content: [{ type: "text", text: result.text }], isError: result.isError }
      }
    }

    log("info", `Tool call: ${toolName}`, `args: [${Object.keys(toolArgs).join(", ")}]`)

    const toolDef = this.tools.find((t) => t.name === toolName)
    if (!toolDef) {
      return {
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32602, message: `Unknown tool: ${toolName}` },
      }
    }

    const generation = this.refreshOnCall ? this.laneGeneration : undefined
    const response = await this.delegateToIPC(request.id, toolName, toolArgs, generation)
    if (this.refreshOnCall && response?.result) {
      const result = response.result as MCPToolResult
      const text = result.content
        .filter(block => block.type === "text")
        .map(block => (block as { text: string }).text)
        .join("\n")
      if (text.length > PAGE_CHARS)
        return {
          ...response,
          result: {
            ...result,
            content: [
              { type: "text", text: this.resultPager.first(text, generation) },
              ...result.content.filter(block => block.type !== "text")
            ]
          }
        }
    }
    return response
  }

  private reloadToolsFile(): boolean {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.toolsPath, "utf8")) as MCPToolsFile
      if (!Array.isArray(parsed.tools)) return false
      this.updateTools(parsed.tools, parsed.ipcPort, parsed.ipcSecret)
      this.laneGeneration = typeof parsed.laneGeneration === "string" ? parsed.laneGeneration : undefined
      this.resultPager.setGeneration(this.laneGeneration)
      return true
    } catch { return false }
  }

  updateTools(tools: MCPToolDefinition[], ipcPort?: number, ipcSecret?: string): void {
    const changed = !this.refreshOnCall || !isDeepStrictEqual(this.tools, tools)
    this.tools = tools
    if (ipcPort !== undefined) {
      this.ipcPort = ipcPort
    }
    if (ipcSecret !== undefined) {
      this.ipcSecret = ipcSecret
    }
    if (changed) {
      log("info", `Updated tool list: ${tools.length} tool(s)${ipcPort ? ` (ipcPort: ${ipcPort})` : ""}`)
      sendNotification("notifications/tools/list_changed", {})
    }
  }

  // -------------------------------------------------------------------------
  // IPC delegation
  // -------------------------------------------------------------------------

  private async checkHealth(): Promise<boolean> {
    if (!this.ipcPort) return false

    return new Promise<boolean>((resolve) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: this.ipcPort,
          path: "/health",
          method: "GET",
          timeout: 5_000,
        },
        (res) => {
          let data = ""
          res.on("data", (chunk: Buffer) => { data += chunk.toString() })
          res.on("end", () => {
            try {
              const parsed = JSON.parse(data) as { status?: string }
              resolve(parsed.status === "ok")
            } catch {
              resolve(false)
            }
          })
        },
      )
      req.on("error", () => resolve(false))
      req.on("timeout", () => {
        req.destroy()
        resolve(false)
      })
      req.end()
    })
  }

  private async delegateToIPC(
    requestId: number | string,
    toolName: string,
    args: Record<string, unknown>,
    laneGeneration?: string,
  ): Promise<JsonRpcResponse | null> {
    if (!this.ipcPort) {
      return {
        jsonrpc: "2.0",
        id: requestId,
        result: {
          content: [
            {
              type: "text",
              text: `Tool "${toolName}" cannot be executed: IPC not configured.`,
            },
          ],
          isError: true,
        } satisfies MCPToolResult,
      }
    }

    const controller = new AbortController()
    const port = this.ipcPort, secret = this.ipcSecret
    let callId = this.refreshOnCall ? `${BRIDGE_ID}-${++globalCallCounter}` : ""
    let cancellation: Promise<void> | undefined
    const flight: BridgeFlight = { cancelled: false, cancel: (reason = "mcp-cancelled") => {
        if (flight.cancelled) return cancellation ?? Promise.resolve()
        flight.cancelled = true
        if (!this.refreshOnCall) { controller.abort(); return Promise.resolve() }
        // Capture ownership before awaiting so cancellation is marked before disconnecting.
        cancellation = httpPost(`http://127.0.0.1:${port}/tool/cancel`,
          { callId, reason, laneId: this.toolsPath, laneGeneration },
          CANCEL_MARKER_TIMEOUT_MS,
          secret
        )
          .then(() => {}, () => { log("warn", "IPC cancellation marker failed") }).finally(() => controller.abort())
        return cancellation
      } }
    this.inFlight.set(requestId, flight)
    try {
      if (!this.ipcHealthy) {
        const healthy = await this.checkHealth()
        if (flight.cancelled || controller.signal.aborted) return null
        if (!healthy) {
          return {
            jsonrpc: "2.0",
            id: requestId,
            result: {
              content: [
                {
                  type: "text",
                  text: `Tool "${toolName}" requires the harness runtime but the IPC server is not responding. ` +
                    `The server may have crashed or not started yet.`,
                },
              ],
              isError: true,
            } satisfies MCPToolResult,
          }
        }
        this.ipcHealthy = true
      }

      // Blocks until the harness executes the tool
      if (!this.refreshOnCall) callId = `${BRIDGE_ID}-${++globalCallCounter}`
      const response = await httpPost(
        `http://127.0.0.1:${this.refreshOnCall ? port : this.ipcPort}/tool/pending`,
        { callId, toolName, args, laneId: this.toolsPath,
          ...(laneGeneration !== undefined ? { laneGeneration } : {}),
        },
        this.timeoutMs,
        this.refreshOnCall ? secret : this.ipcSecret,
        controller.signal,
      )
      if (flight.cancelled || controller.signal.aborted) return null

      if (response.status === "success") {
        // If structured content is available (may include images), use it
        if (response.content && response.content.length > 0) {
          const mcpContent: MCPContentBlock[] = response.content.map((block) => {
            if (block.type === "image" && block.data && block.mimeType) {
              return { type: "image" as const, data: block.data, mimeType: block.mimeType }
            }
            return { type: "text" as const, text: block.text ?? "" }
          })

          return {
            jsonrpc: "2.0",
            id: requestId,
            result: { content: mcpContent } satisfies MCPToolResult,
          }
        }

        // Fallback: text-only result (backward compatible)
        return {
          jsonrpc: "2.0",
          id: requestId,
          result: {
            content: [{ type: "text", text: response.result ?? "" }],
          } satisfies MCPToolResult,
        }
      } else {
        return {
          jsonrpc: "2.0",
          id: requestId,
          result: {
            content: [{ type: "text", text: `Error: ${response.error ?? "Unknown error"}` }],
            isError: true,
          } satisfies MCPToolResult,
        }
      }
    } catch (err) {
      if (flight.cancelled || controller.signal.aborted) return null
      this.ipcHealthy = false
      const message = err instanceof Error ? err.message : String(err)
      log("error", `IPC delegation failed for ${toolName}:`, message)
      return {
        jsonrpc: "2.0",
        id: requestId,
        result: {
          content: [{ type: "text", text: "Tool execution failed" }],
          isError: true,
        } satisfies MCPToolResult,
      }
    } finally {
      if (this.inFlight.get(requestId) === flight) this.inFlight.delete(requestId)
    }
  }

  async close(): Promise<void> {
    if (!this.refreshOnCall) return
    this.closing = true
    await Promise.all([...this.inFlight.values()].map(flight => flight.cancel("bridge-closed")))
  }
}

// ---------------------------------------------------------------------------
// Stdio transport
// ---------------------------------------------------------------------------

function sendResponse(response: JsonRpcResponse): void {
  const line = JSON.stringify(response) + "\n"
  process.stdout.write(line)
}

function sendNotification(method: string, params: unknown): void {
  const msg = { jsonrpc: "2.0", method, params }
  const line = JSON.stringify(msg) + "\n"
  process.stdout.write(line)
}

// ---------------------------------------------------------------------------
// File watcher for tool definitions
// ---------------------------------------------------------------------------

const TOOLS_FILE_CHECK_MS = 500

function watchToolsFile(toolsPath: string, server: MCPBridgeServer, persistent = false, retireOnRemoval = false): void {
  let debounceTimer: ReturnType<typeof setTimeout> | null = null, retired = false, checked = ""
  const reload = () => {
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      try {
        const raw = fs.readFileSync(toolsPath, "utf-8")
        const parsed = JSON.parse(raw) as MCPToolsFile
        if (Array.isArray(parsed.tools)) {
          server.updateTools(parsed.tools, parsed.ipcPort, parsed.ipcSecret)
        }
      } catch (err) {
        if (retireOnRemoval && (err as NodeJS.ErrnoException).code === "ENOENT") {
          if (retired) return
          retired = true
          void server.close().finally(() => process.exit(0))
          return
        }
        log("warn", `Failed to reload tools file: ${err}`)
      }
    }, 100)
  }

  // fs.watch can miss a change or report it many seconds late.
  if (persistent || retireOnRemoval) setInterval(() => fs.stat(toolsPath, (err, stat) => {
    if (err) { if (retireOnRemoval && err.code === "ENOENT") reload(); return }
    if (!persistent) return
    const version = `${stat.ino}:${stat.mtimeMs}:${stat.size}`
    if (version !== checked) { checked = version; reload() }
  }), TOOLS_FILE_CHECK_MS).unref()

  try {
    fs.watch(persistent ? dirname(toolsPath) : toolsPath, (_event, filename) => {
      if (persistent && filename !== null && String(filename) !== basename(toolsPath)) return
      reload()
    })

    log("info", `Watching tools file for changes: ${toolsPath}`)
  } catch (err) {
    log("warn", `Could not watch tools file: ${err}`)
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const { toolsPath, cwd, timeoutMs } = parseBridgeOptions(process.argv.slice(2))
  if (!toolsPath) {
    log("error", "Missing required --tools argument")
    process.exit(1)
  }

  log("info", `Starting MCP bridge server (cwd: ${cwd})`)
  log("info", `Tools file: ${toolsPath}`)

  const toolsFile = loadToolsFile(toolsPath)
  const effectiveCwd = toolsFile.cwd ?? cwd

  const server = new MCPBridgeServer(
    toolsFile.tools,
    effectiveCwd,
    toolsPath,
    toolsFile.ipcPort,
    toolsFile.ipcSecret,
    timeoutMs,
    toolsFile.refreshOnCall === true,
    toolsFile.laneGeneration
  )

  watchToolsFile(toolsPath, server, toolsFile.refreshOnCall === true, toolsFile.retireOnRemoval === true)

  const rl = createInterface({ input: process.stdin })

  rl.on("line", async (line: string) => {
    try {
      const trimmed = line.trim()
      if (!trimmed) return

      let msg: JsonRpcMessage
      try {
        msg = JSON.parse(trimmed) as JsonRpcMessage
      } catch {
        log("warn", "Received non-JSON input:", trimmed.slice(0, 100))
        return
      }

      const response = await server.handleMessage(msg)
      if (response) {
        sendResponse(response)
      }
    } catch (err) {
      log("error", "Failed to handle message", String(err))
    }
  })

  rl.on("close", () => {
    log("info", "stdin closed, shutting down")
    if (toolsFile.refreshOnCall === true) void server.close().finally(() => process.exit(0))
    else process.exit(0)
  })

  process.on("SIGTERM", () => {
    log("info", "Received SIGTERM, shutting down")
    if (toolsFile.refreshOnCall === true) void server.close().finally(() => process.exit(0))
    else process.exit(0)
  })

  process.on("SIGINT", () => {
    log("info", "Received SIGINT, shutting down")
    if (toolsFile.refreshOnCall === true) void server.close().finally(() => process.exit(0))
    else process.exit(0)
  })

  log("info", "MCP bridge server ready")
}

main().catch((err) => {
  log("error", "Fatal error:", err)
  process.exit(1)
})

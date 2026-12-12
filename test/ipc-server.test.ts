import { describe, test, expect, afterEach, spyOn, jest, mock } from "bun:test"
import { createConnection } from "node:net"
import { EventEmitter } from "node:events"
import {
  createIPCServer,
  type IPCServer,
  type ToolExecuteResponse,
  type PendingToolCall,
} from "../src/ipc-server"
import { LaneRouter } from "../src/lane-router"

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Make an HTTP request to the IPC server and return parsed JSON. */
async function httpRequest(
  port: number,
  method: string,
  path: string,
  body?: unknown,
  authToken?: string,
): Promise<{ status: number; body: unknown }> {
  const url = `http://127.0.0.1:${port}${path}`
  const headers: Record<string, string> = {}
  if (body) headers["Content-Type"] = "application/json"
  if (authToken) headers["Authorization"] = `Bearer ${authToken}`
  const options: RequestInit = {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  }

  const response = await fetch(url, options)
  const text = await response.text()
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = text
  }
  return { status: response.status, body: parsed }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("IPCServer", () => {
  let server: IPCServer
  let port: number
  let secret: string

  afterEach(async () => {
    if (server) {
      await server.stop()
    }
  })

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  describe("start()", () => {
    for (const retired of ["expired", "closed", "cancelled", "resolved"]) {
      test(`withdraws a buffered call when its request is ${retired}`, async () => {
        server = createIPCServer({ callMs: retired === "expired" ? 20 : 1_000 })
        port = await server.start()
        const controller = new AbortController()
        const router = server.getLaneRouter()
        let routed!: () => void
        let withdrawn!: () => void
        const registered = new Promise<void>(resolve => { routed = resolve })
        const released = new Promise<void>(resolve => { withdrawn = resolve })
        const route = router.route.bind(router)
        const withdraw = router.withdraw.bind(router)
        const routeSpy = spyOn(router, "route").mockImplementation(call => { route(call); routed() })
        const withdrawSpy = spyOn(router, "withdraw").mockImplementation(id => { withdraw(id); withdrawn() })
        const pending = fetch(`http://127.0.0.1:${port}/tool/pending`, {
          method: "POST", signal: controller.signal,
          headers: { Authorization: `Bearer ${server.getSecret()}`, "Content-Type": "application/json" },
          body: JSON.stringify({ callId: "buffered", toolName: "bash", args: {} }),
        }).then(response => response.json(), () => undefined)
        await registered
        expect(server.getLaneRouter().getBufferedCallCount()).toBe(1)
        expect(server.hasPendingCall("buffered")).toBe(true)
        if (retired === "closed") controller.abort()
        else if (retired === "cancelled") {
          await httpRequest(port, "POST", "/tool/cancel", { callId: "buffered" }, server.getSecret())
        } else if (retired === "resolved") {
          server.resolveToolResult({ callId: "buffered", result: "done" })
        }
        await pending
        await released
        routeSpy.mockRestore()
        withdrawSpy.mockRestore()
        expect(server.getPendingCount()).toBe(0)
        expect(server.hasPendingCall("buffered")).toBe(false)
        expect(server.getLaneRouter().getBufferedCallCount()).toBe(0)
        const delivered = mock(() => {})
        server.getLaneRouter().register("late-lane", delivered)
        expect(delivered).not.toHaveBeenCalled()
      })
    }
    for (const [callMs, label] of [[20, "20-millisecond"], [60_000, "1-minute"], [61_000, "61-second"], [90_000, "90-second"]] as const) {
      test(`formats the ${callMs} ms limit as ${label}`, async () => {
        server = createIPCServer({ callMs })
        port = await server.start()
        let routed!: () => void
        const registered = new Promise<void>(resolve => { routed = resolve })
        server.getLaneRouter().register("formatted", routed)
        jest.useFakeTimers()
        try {
          const pending = httpRequest(port, "POST", "/tool/pending", {
            callId: "formatted", toolName: "bash", args: {},
          }, server.getSecret())
          await registered
          jest.advanceTimersByTime(callMs)
          expect((await pending).body).toEqual({
            status: "error", code: "TOOL_TIMEOUT",
            error: `Tool "bash" did not finish within the ${label} tool time limit (mcpTimeout)`,
          })
        } finally {
          jest.useRealTimers()
        }
      })
    }
    test("releases a pending entry and its timer when the bridge disconnects", async () => {
      server = createIPCServer({ callMs: 100 })
      port = await server.start()
      let routed!: () => void
      const registered = new Promise<void>(resolve => { routed = resolve })
      server.getLaneRouter().register("closed", routed)
      const socket = createConnection({ host: "127.0.0.1", port })
      await new Promise<void>(resolve => socket.once("connect", resolve))
      const body = JSON.stringify({ callId: "closed-call", toolName: "bash", args: {} })
      socket.write(`POST /tool/pending HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${server.getSecret()}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
      await registered
      const entry = (server as any).pendingCalls.get("closed-call")
      expect(server.getPendingCount()).toBe(1)
      const clear = spyOn(globalThis, "clearTimeout")
      try {
        socket.destroy()
        for (let i = 0; i < 50 && server.getPendingCount(); i++) {
          await new Promise(resolve => setTimeout(resolve, 5))
        }
        expect(server.getPendingCount()).toBe(0)
        expect(clear).toHaveBeenCalledWith(entry.timer)
      } finally {
        clear.mockRestore()
      }
      server.resolveToolResult({ callId: "closed-call", result: "late" })
      expect(server.getPendingCount()).toBe(0)
    })
    test("expires a call at the configured limit and names the tool", async () => {
      server = createIPCServer({ callMs: 20 })
      port = await server.start()
      server.getLaneRouter().register("limit", () => {})
      const response = await httpRequest(port, "POST", "/tool/pending", {
        callId: "limited", toolName: "bash", args: {},
      }, server.getSecret())
      expect(response.body).toEqual({
        status: "error", code: "TOOL_TIMEOUT",
        error: 'Tool "bash" did not finish within the 20-millisecond tool time limit (mcpTimeout)',
      })
      expect(server.getPendingCount()).toBe(0)
      expect(server.hasRetiredCall("limited")).toBe(true)
      server.resolveToolResult({ callId: "limited", result: "late" })
      expect(server.getPendingCount()).toBe(0)
      expect(server.hasRetiredCall("limited")).toBe(true)
      await server.stop()
      expect(server.hasRetiredCall("limited")).toBe(false)
    })

    for (const destroyed of ["response", "socket"]) {
      test(`does not route a call when its ${destroyed} closed while reading the body`, async () => {
        server = createIPCServer()
        const req = Object.assign(new EventEmitter(), { socket: { destroyed: false } })
        const res = Object.assign(new EventEmitter(), { destroyed: false, writeHead: mock(), end: mock() })
        const routed = mock(() => {})
        server.getLaneRouter().register("disconnected", routed)
        const pending = (server as any).handleToolPending(req, res)
        req.emit("data", Buffer.from(JSON.stringify({ callId: "disconnected", toolName: "bash" })))
        req.emit("end")
        if (destroyed === "response") res.destroyed = true
        else req.socket.destroyed = true
        res.emit("close")
        await Promise.resolve()
        try {
          expect(server.getPendingCount()).toBe(0)
          expect(routed).not.toHaveBeenCalled()
          expect(server.hasRetiredCall("disconnected")).toBe(true)
          await pending
          expect(res.writeHead).not.toHaveBeenCalled()
        } finally {
          await server.stop()
          await pending
        }
      })
    }

    test("bounds the record of retired call ids", async () => {
      server = createIPCServer({ callMs: 1 })
      port = await server.start()
      server.getLaneRouter().register("expire-many", () => {})
      for (let batch = 0; batch < 11; batch++) {
        await Promise.all(Array.from({ length: 100 }, (_, offset) => httpRequest(port, "POST", "/tool/pending", {
          callId: `expired-${batch * 100 + offset}`, toolName: "bash", args: {},
        }, server.getSecret())))
      }
      expect(server.hasRetiredCall("expired-0")).toBe(false)
      expect(server.hasRetiredCall("expired-1099")).toBe(true)
      expect(server.getRetiredCallIds()).toHaveLength(1_000)
    })
    test("starts on a random port and returns the port number", async () => {
      server = createIPCServer()
      port = await server.start()

      expect(port).toBeGreaterThan(0)
      expect(port).toBeLessThan(65536)
      expect(server.getPort()).toBe(port)
    })

    for (const reason of ["closed", "cancelled"]) {
      test(`retires a call whose bridge request was ${reason}`, async () => {
        server = createIPCServer()
        port = await server.start()
        let routed!: () => void
        const registered = new Promise<void>(resolve => { routed = resolve })
        server.getLaneRouter().register("retired", routed)
        const controller = new AbortController()
        const pending = fetch(`http://127.0.0.1:${port}/tool/pending`, {
          method: "POST", signal: controller.signal,
          headers: { Authorization: `Bearer ${server.getSecret()}` },
          body: JSON.stringify({ callId: "retired-call", toolName: "bash" }),
        }).then(response => response.json(), () => undefined)
        await registered
        let withdrawn!: () => void
        const released = new Promise<void>(resolve => { withdrawn = resolve })
        const router = server.getLaneRouter()
        const withdraw = router.withdraw.bind(router)
        const spy = spyOn(router, "withdraw").mockImplementation(id => { withdraw(id); withdrawn() })
        try {
          if (reason === "closed") controller.abort()
          else await httpRequest(port, "POST", "/tool/cancel", { callId: "retired-call" }, server.getSecret())
          await released
          await pending
          expect(server.hasRetiredCall("retired-call")).toBe(true)
          expect(server.getRetiredCallIds()).toEqual(["retired-call"])
          server.resolveToolResult({ callId: "retired-call", result: "late" })
          expect(server.hasPendingCall("retired-call")).toBe(false)
        } finally {
          spy.mockRestore()
        }
      })
    }

    test("throws if started twice", async () => {
      server = createIPCServer()
      await server.start()

      expect(server.start()).rejects.toThrow("already running")
    })
  })

  describe("stop()", () => {
    test("cleans up and resets port to null", async () => {
      server = createIPCServer()
      port = await server.start()

      expect(server.getPort()).toBe(port)

      await server.stop()

      expect(server.getPort()).toBeNull()
    })

    test("is safe to call when not started", async () => {
      server = createIPCServer()
      // Should not throw
      await server.stop()
    })

    test("resolves pending calls with error on stop", async () => {
      server = createIPCServer()
      port = await server.start()
      secret = server.getSecret()

      // Register a lane so the call gets routed
      const router = server.getLaneRouter()
      router.register("sess-1", () => {
        // Don't resolve — let it stay pending
      })

      // Start a pending tool call (don't await it)
      const callPromise = httpRequest(port, "POST", "/tool/pending", {
        callId: "call-1",
        toolName: "bash",
        args: { command: "ls" },
      }, secret)

      // Give the request time to reach the server
      await new Promise((r) => setTimeout(r, 50))

      expect(server.getPendingCount()).toBe(1)

      // Stop the server — should resolve the pending call with error
      await server.stop()

      expect(server.getPendingCount()).toBe(0)
      expect(server.hasRetiredCall("closed-call")).toBe(false)

      // The HTTP request should complete (with an error response or connection error)
      try {
        const result = await callPromise
        const body = result.body as ToolExecuteResponse
        expect(body.status).toBe("error")
      } catch {
        // Connection error is also acceptable — server closed
      }
    })

    test("stops with an open connection and delivers pending shutdown responses", async () => {
      server = createIPCServer()
      port = await server.start()
      secret = server.getSecret()

      // An accepted connection without a request must not keep stop() waiting.
      const idleSocket = createConnection({ host: "127.0.0.1", port })
      try {
        await new Promise<void>((resolve, reject) => {
          idleSocket.once("connect", resolve)
          idleSocket.once("error", reject)
        })

        const registered = new Promise<void>((resolve) => {
          server.getLaneRouter().register("sess-shutdown", () => resolve())
        })
        const callPromise = httpRequest(port, "POST", "/tool/pending", {
          callId: "call-shutdown",
          toolName: "bash",
          args: {},
        }, secret)
        await registered
        expect(server.getPendingCount()).toBe(1)

        // No connection-error fallback: the complete shutdown JSON must arrive.
        const [response] = await Promise.all([callPromise, server.stop()])
        expect(response.status).toBe(200)
        expect(response.body).toEqual({
          status: "error",
          error: "IPC server shutting down",
          code: "SERVER_SHUTDOWN",
        })
        expect(server.getPendingCount()).toBe(0)
        expect(server.getPort()).toBeNull()
      } finally {
        idleSocket.destroy()
      }
    })
  })

  // -------------------------------------------------------------------------
  // Authentication
  // -------------------------------------------------------------------------

  describe("authentication", () => {
    test("returns 401 for requests without Authorization header", async () => {
      server = createIPCServer()
      port = await server.start()

      const { status } = await httpRequest(port, "POST", "/tool/pending", {
        callId: "call-1",
        toolName: "bash",
        args: {},
      })

      expect(status).toBe(401)
    })

    test("returns 401 for requests with invalid token", async () => {
      server = createIPCServer()
      port = await server.start()

      const { status } = await httpRequest(port, "POST", "/tool/pending", {
        callId: "call-1",
        toolName: "bash",
        args: {},
      }, "wrong-token")

      expect(status).toBe(401)
    })

    test("health endpoint does not require authentication", async () => {
      server = createIPCServer()
      port = await server.start()

      const { status } = await httpRequest(port, "GET", "/health")
      expect(status).toBe(200)
    })

    test("getSecret() returns a non-empty hex string", () => {
      server = createIPCServer()
      secret = server.getSecret()

      expect(secret).toBeTruthy()
      expect(secret).toMatch(/^[a-f0-9]+$/)
      expect(secret.length).toBe(64) // 32 bytes = 64 hex chars
    })
  })

  // -------------------------------------------------------------------------
  // GET /health
  // -------------------------------------------------------------------------

  describe("GET /health", () => {
    test("returns status ok with uptime and pending count", async () => {
      server = createIPCServer()
      port = await server.start()

      const { status, body } = await httpRequest(port, "GET", "/health")

      expect(status).toBe(200)
      const health = body as { status: string; uptime: number; pendingCalls: number }
      expect(health.status).toBe("ok")
      expect(health.uptime).toBeGreaterThanOrEqual(0)
      expect(health.pendingCalls).toBe(0)
    })
  })

  // -------------------------------------------------------------------------
  // POST /tool/pending + POST /tool/result — Hold-and-wait pattern
  // -------------------------------------------------------------------------

  describe("POST /tool/pending + /tool/result", () => {
    test("holds response until result is sent via /tool/result", async () => {
      server = createIPCServer()
      port = await server.start()
      secret = server.getSecret()

      // Register a lane to capture the tool call
      let receivedCall: PendingToolCall | null = null
      const router = server.getLaneRouter()
      router.register("sess-1", (call) => {
        receivedCall = call
      })

      // Start a pending call (don't await — it blocks)
      const pendingPromise = httpRequest(port, "POST", "/tool/pending", {
        callId: "call-1",
        toolName: "bash",
        args: { command: "echo hello" },
      }, secret)

      // Wait for the call to be registered
      await new Promise((r) => setTimeout(r, 50))

      expect(server.getPendingCount()).toBe(1)
      expect(receivedCall).not.toBeNull()
      expect(receivedCall!.callId).toBe("call-1")
      expect(receivedCall!.toolName).toBe("bash")
      expect(receivedCall!.args).toEqual({ command: "echo hello" })

      // Send the result
      const resultResponse = await httpRequest(port, "POST", "/tool/result", {
        callId: "call-1",
        result: "hello\n",
        isError: false,
      }, secret)

      expect(resultResponse.status).toBe(200)
      expect((resultResponse.body as { status: string }).status).toBe("ok")

      // The pending call should now resolve
      const pendingResult = await pendingPromise
      expect(pendingResult.status).toBe(200)
      const body = pendingResult.body as ToolExecuteResponse
      expect(body.status).toBe("success")
      expect(body.result).toBe("hello\n")

      expect(server.getPendingCount()).toBe(0)
    })

    test("returns error result when isError is true", async () => {
      server = createIPCServer()
      port = await server.start()
      secret = server.getSecret()

      server.getLaneRouter().register("sess-1", () => {})

      const pendingPromise = httpRequest(port, "POST", "/tool/pending", {
        callId: "call-err",
        toolName: "bash",
        args: { command: "false" },
      }, secret)

      await new Promise((r) => setTimeout(r, 50))

      await httpRequest(port, "POST", "/tool/result", {
        callId: "call-err",
        result: "Command failed with exit code 1",
        isError: true,
      }, secret)

      const pendingResult = await pendingPromise
      const body = pendingResult.body as ToolExecuteResponse
      expect(body.status).toBe("error")
      expect(body.error).toBe("Command failed with exit code 1")
    })

    test("returns 404 for /tool/result with unknown callId", async () => {
      server = createIPCServer()
      port = await server.start()
      secret = server.getSecret()

      const { status, body } = await httpRequest(port, "POST", "/tool/result", {
        callId: "nonexistent",
        result: "some result",
      }, secret)

      expect(status).toBe(404)
      expect((body as { code: string }).code).toBe("NOT_FOUND")
    })

    test("returns INVALID_REQUEST for malformed JSON on /tool/pending", async () => {
      server = createIPCServer()
      port = await server.start()
      secret = server.getSecret()

      const response = await fetch(`http://127.0.0.1:${port}/tool/pending`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${secret}`,
        },
        body: "not valid json{{{",
      })

      expect(response.status).toBe(400)
      const result = (await response.json()) as ToolExecuteResponse
      expect(result.code).toBe("INVALID_REQUEST")
    })

    test("returns INVALID_REQUEST for missing required fields on /tool/pending", async () => {
      server = createIPCServer()
      port = await server.start()
      secret = server.getSecret()

      const { status, body } = await httpRequest(port, "POST", "/tool/pending", {
        args: {},
      }, secret)

      expect(status).toBe(400)
      expect((body as { code: string }).code).toBe("INVALID_REQUEST")
    })

    test("handles concurrent pending calls", async () => {
      server = createIPCServer()
      port = await server.start()
      secret = server.getSecret()

      const receivedCalls: PendingToolCall[] = []
      server.getLaneRouter().register("sess-1", (call) => {
        receivedCalls.push(call)
      })

      // Start 3 concurrent pending calls
      const promises = [
        httpRequest(port, "POST", "/tool/pending", {
          callId: "call-a",
          toolName: "bash",
          args: { command: "echo a" },
        }, secret),
        httpRequest(port, "POST", "/tool/pending", {
          callId: "call-b",
          toolName: "read_file",
          args: { filePath: "/tmp/test" },
        }, secret),
        httpRequest(port, "POST", "/tool/pending", {
          callId: "call-c",
          toolName: "glob",
          args: { pattern: "*.ts" },
        }, secret),
      ]

      await new Promise((r) => setTimeout(r, 50))
      expect(server.getPendingCount()).toBe(3)
      expect(receivedCalls).toHaveLength(3)

      // Resolve all
      await httpRequest(port, "POST", "/tool/result", { callId: "call-a", result: "a" }, secret)
      await httpRequest(port, "POST", "/tool/result", { callId: "call-b", result: "b" }, secret)
      await httpRequest(port, "POST", "/tool/result", { callId: "call-c", result: "c" }, secret)

      const results = await Promise.all(promises)
      for (const r of results) {
        expect((r.body as ToolExecuteResponse).status).toBe("success")
      }

      expect(server.getPendingCount()).toBe(0)
    })
  })

  // -------------------------------------------------------------------------
  // resolveToolResult() — in-process resolution
  // -------------------------------------------------------------------------

  describe("resolveToolResult()", () => {
    test("resolves a pending call directly (in-process)", async () => {
      server = createIPCServer()
      port = await server.start()
      secret = server.getSecret()

      server.getLaneRouter().register("sess-1", () => {})

      const pendingPromise = httpRequest(port, "POST", "/tool/pending", {
        callId: "call-direct",
        toolName: "bash",
        args: {},
      }, secret)

      await new Promise((r) => setTimeout(r, 50))
      expect(server.getPendingCount()).toBe(1)

      // Resolve directly via the in-process method
      server.resolveToolResult({
        callId: "call-direct",
        result: "direct result",
        isError: false,
      })

      const result = await pendingPromise
      const body = result.body as ToolExecuteResponse
      expect(body.status).toBe("success")
      expect(body.result).toBe("direct result")
    })

    test("silently ignores unknown callId", () => {
      server = createIPCServer()
      // Should not throw
      server.resolveToolResult({
        callId: "nonexistent",
        result: "whatever",
      })
    })
  })

  // -------------------------------------------------------------------------
  // getLaneRouter() — lane-based routing
  // -------------------------------------------------------------------------

  describe("getLaneRouter()", () => {
    test("notifies lane handler when a pending call arrives", async () => {
      server = createIPCServer()
      port = await server.start()
      secret = server.getSecret()

      const calls: PendingToolCall[] = []
      server.getLaneRouter().register("sess-1", (call) => {
        calls.push(call)
      })

      // Start a pending call
      const pendingPromise = httpRequest(port, "POST", "/tool/pending", {
        callId: "call-notify",
        toolName: "bash",
        args: { command: "ls" },
      }, secret)

      await new Promise((r) => setTimeout(r, 50))

      expect(calls).toHaveLength(1)
      expect(calls[0].callId).toBe("call-notify")
      expect(calls[0].toolName).toBe("bash")

      // Clean up
      server.resolveToolResult({ callId: "call-notify", result: "done" })
      await pendingPromise
    })

    test("buffers calls that arrive before a lane is registered", async () => {
      server = createIPCServer()
      port = await server.start()
      secret = server.getSecret()

      // Start a pending call WITHOUT a lane registered
      const pendingPromise = httpRequest(port, "POST", "/tool/pending", {
        callId: "call-buffered",
        toolName: "bash",
        args: { command: "ls" },
      }, secret)

      await new Promise((r) => setTimeout(r, 50))

      // Now register a lane — should flush the buffered call
      const calls: PendingToolCall[] = []
      server.getLaneRouter().register("sess-1", (call) => {
        calls.push(call)
      })

      expect(calls).toHaveLength(1)
      expect(calls[0].callId).toBe("call-buffered")

      // Clean up
      server.resolveToolResult({ callId: "call-buffered", result: "done" })
      await pendingPromise
    })
  })

  // -------------------------------------------------------------------------
  // POST /tool/cancel
  // -------------------------------------------------------------------------

  describe("POST /tool/cancel", () => {
    test("cancels a pending tool call", async () => {
      server = createIPCServer()
      port = await server.start()
      secret = server.getSecret()

      server.getLaneRouter().register("sess-1", () => {})

      // Start a pending call
      const pendingPromise = httpRequest(port, "POST", "/tool/pending", {
        callId: "call-cancel-1",
        toolName: "bash",
        args: {},
      }, secret)

      await new Promise((r) => setTimeout(r, 50))
      expect(server.getPendingCount()).toBe(1)

      // Cancel it
      const cancelResult = await httpRequest(port, "POST", "/tool/cancel", {
        callId: "call-cancel-1",
      }, secret)

      expect((cancelResult.body as { cancelled: boolean }).cancelled).toBe(true)

      // The pending call should resolve with a cancellation error
      const pendingResult = await pendingPromise
      const body = pendingResult.body as ToolExecuteResponse
      expect(body.status).toBe("error")
      expect(body.code).toBe("TOOL_CANCELLED")

      expect(server.getPendingCount()).toBe(0)
    })

    test("returns cancelled: false for unknown callId", async () => {
      server = createIPCServer()
      port = await server.start()
      secret = server.getSecret()

      const { body } = await httpRequest(port, "POST", "/tool/cancel", {
        callId: "nonexistent",
      }, secret)

      expect((body as { cancelled: boolean }).cancelled).toBe(false)
    })

    test("returns error for missing callId", async () => {
      server = createIPCServer()
      port = await server.start()
      secret = server.getSecret()

      const { status } = await httpRequest(port, "POST", "/tool/cancel", {}, secret)

      expect(status).toBe(400)
    })
  })

  // -------------------------------------------------------------------------
  // 404 for unknown routes (with valid auth)
  // -------------------------------------------------------------------------

  describe("unknown routes", () => {
    test("returns 401 for unknown paths without auth", async () => {
      server = createIPCServer()
      port = await server.start()

      const { status } = await httpRequest(port, "GET", "/unknown")
      expect(status).toBe(401)
    })

    test("returns 404 for unknown paths with valid auth", async () => {
      server = createIPCServer()
      port = await server.start()
      secret = server.getSecret()

      const { status } = await httpRequest(port, "POST", "/unknown", {}, secret)
      expect(status).toBe(404)
    })

    test("returns 404 for wrong method on known path", async () => {
      server = createIPCServer()
      port = await server.start()
      secret = server.getSecret()

      // GET /tool/pending with auth — should be 404 (wrong method)
      const { status } = await httpRequest(port, "GET", "/tool/pending", undefined, secret)
      expect(status).toBe(404)
    })
  })

  // -------------------------------------------------------------------------
  // Image content support
  // -------------------------------------------------------------------------

  describe("Image content support", () => {
    test("tool result with content field passes through to pending response", async () => {
      server = createIPCServer()
      port = await server.start()
      secret = server.getSecret()

      server.getLaneRouter().register("sess-1", () => {})

      const pendingPromise = httpRequest(port, "POST", "/tool/pending", {
        callId: "call-img-1",
        toolName: "screenshot",
        args: {},
      }, secret)

      await new Promise((r) => setTimeout(r, 50))
      expect(server.getPendingCount()).toBe(1)

      // Send result with content field including an image block
      await httpRequest(port, "POST", "/tool/result", {
        callId: "call-img-1",
        result: "Screenshot captured",
        isError: false,
        content: [
          { type: "text", text: "Screenshot captured" },
          { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
        ],
      }, secret)

      const pendingResult = await pendingPromise
      const body = pendingResult.body as ToolExecuteResponse
      expect(body.status).toBe("success")
      expect(body.result).toBe("Screenshot captured")
      expect(body.content).toBeDefined()
      expect(body.content).toHaveLength(2)
      expect(body.content![0]).toEqual({ type: "text", text: "Screenshot captured" })
      expect(body.content![1]).toEqual({ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" })
    })

    test("tool result without content field works as before", async () => {
      server = createIPCServer()
      port = await server.start()
      secret = server.getSecret()

      server.getLaneRouter().register("sess-1", () => {})

      const pendingPromise = httpRequest(port, "POST", "/tool/pending", {
        callId: "call-text-only",
        toolName: "bash",
        args: { command: "echo hello" },
      }, secret)

      await new Promise((r) => setTimeout(r, 50))

      // Send result WITHOUT content field — backward compatible
      await httpRequest(port, "POST", "/tool/result", {
        callId: "call-text-only",
        result: "hello\n",
        isError: false,
      }, secret)

      const pendingResult = await pendingPromise
      const body = pendingResult.body as ToolExecuteResponse
      expect(body.status).toBe("success")
      expect(body.result).toBe("hello\n")
      expect(body.content).toBeUndefined()
    })

    test("tool result with mixed text + image content", async () => {
      server = createIPCServer()
      port = await server.start()
      secret = server.getSecret()

      server.getLaneRouter().register("sess-1", () => {})

      const pendingPromise = httpRequest(port, "POST", "/tool/pending", {
        callId: "call-mixed",
        toolName: "render",
        args: {},
      }, secret)

      await new Promise((r) => setTimeout(r, 50))

      const mixedContent = [
        { type: "text", text: "Rendered output:" },
        { type: "image", data: "base64png", mimeType: "image/png" },
        { type: "text", text: "And another view:" },
        { type: "image", data: "base64jpg", mimeType: "image/jpeg" },
      ]

      await httpRequest(port, "POST", "/tool/result", {
        callId: "call-mixed",
        result: "Rendered output:",
        isError: false,
        content: mixedContent,
      }, secret)

      const pendingResult = await pendingPromise
      const body = pendingResult.body as ToolExecuteResponse
      expect(body.status).toBe("success")
      expect(body.content).toHaveLength(4)
      expect(body.content![0]).toEqual({ type: "text", text: "Rendered output:" })
      expect(body.content![1]).toEqual({ type: "image", data: "base64png", mimeType: "image/png" })
      expect(body.content![2]).toEqual({ type: "text", text: "And another view:" })
      expect(body.content![3]).toEqual({ type: "image", data: "base64jpg", mimeType: "image/jpeg" })
    })

    test("resolveToolResult passes content to pending promise", async () => {
      server = createIPCServer()
      port = await server.start()
      secret = server.getSecret()

      server.getLaneRouter().register("sess-1", () => {})

      const pendingPromise = httpRequest(port, "POST", "/tool/pending", {
        callId: "call-resolve-content",
        toolName: "screenshot",
        args: {},
      }, secret)

      await new Promise((r) => setTimeout(r, 50))
      expect(server.getPendingCount()).toBe(1)

      // Resolve directly via the in-process method with content
      server.resolveToolResult({
        callId: "call-resolve-content",
        result: "Screenshot taken",
        isError: false,
        content: [
          { type: "image", data: "resolvedBase64", mimeType: "image/webp" },
        ],
      })

      const result = await pendingPromise
      const body = result.body as ToolExecuteResponse
      expect(body.status).toBe("success")
      expect(body.result).toBe("Screenshot taken")
      expect(body.content).toBeDefined()
      expect(body.content).toHaveLength(1)
      expect(body.content![0]).toEqual({ type: "image", data: "resolvedBase64", mimeType: "image/webp" })
    })
  })

  // -------------------------------------------------------------------------
  // getPendingCount()
  // -------------------------------------------------------------------------

  describe("getPendingCount()", () => {
    test("returns 0 when no calls are pending", async () => {
      server = createIPCServer()
      port = await server.start()

      expect(server.getPendingCount()).toBe(0)
    })

    test("tracks pending calls", async () => {
      server = createIPCServer()
      port = await server.start()
      secret = server.getSecret()

      server.getLaneRouter().register("sess-1", () => {})

      // Start a pending call (don't await)
      const callPromise = httpRequest(port, "POST", "/tool/pending", {
        callId: "call-pending",
        toolName: "bash",
        args: {},
      }, secret)

      // Wait for it to be registered
      await new Promise((r) => setTimeout(r, 50))
      expect(server.getPendingCount()).toBe(1)

      // Resolve the call
      server.resolveToolResult({ callId: "call-pending", result: "done" })
      await callPromise

      expect(server.getPendingCount()).toBe(0)
    })
  })
})

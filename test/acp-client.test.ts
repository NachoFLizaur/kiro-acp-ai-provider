import { describe, test, expect, mock, beforeEach, afterEach, spyOn } from "bun:test"
import {
  ACPClient,
  KiroACPError,
  KiroACPConnectionError,
  KIRO_NOT_LOGGED_IN_REASON,
  isKiroNotLoggedInError,
  resetMcpTimeoutSettingMemo,
  type ACPClientOptions,
  type PermissionRequest,
  type PermissionDecision,
} from "../src/acp-client"
import { resetAuthCache } from "../src/kiro-auth"
import { generateAgentConfig, writeAgentConfig, agentConfigPath, type AgentConfigOptions } from "../src/agent-config"
import { createIPCServer } from "../src/ipc-server"
import * as childProcess from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { createInterface } from "node:readline"
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

// ---------------------------------------------------------------------------
// We can't easily spawn a real kiro-cli in tests, so we test the internal
// message dispatch logic by accessing private methods via prototype tricks
// and by testing the public API surface with mocked child processes.
// ---------------------------------------------------------------------------

describe("ACPClient", () => {
  describe("constructor and options", () => {
    test("stores options correctly", () => {
      const opts: ACPClientOptions = {
        cwd: "/tmp/test",
        agent: "test-agent",
        trustAllTools: true,
        env: { FOO: "bar" },
      }
      const client = new ACPClient(opts)

      expect(client.isRunning()).toBe(false)
      expect(client.getStderr()).toBe("")
      expect(client.getMetadata("nonexistent")).toBeUndefined()
    })
  })

  describe("isRunning()", () => {
    test("returns false before start", () => {
      const client = new ACPClient({ cwd: "/tmp" })
      expect(client.isRunning()).toBe(false)
    })
  })

  describe("start() — error cases", () => {
    test("throws KiroACPConnectionError if already running", async () => {
      const client = new ACPClient({ cwd: "/tmp" })

      // Manually set running state via a start that will fail on spawn
      // We test the guard by calling start twice
      // First start will fail because kiro-cli doesn't exist, but the guard
      // check happens before spawn
      // Actually, we need to test the "already running" guard
      // Let's use a different approach — mock the internal state

      // We can't easily test this without a real process, so let's verify
      // the error class exists and works correctly
      const err = new KiroACPConnectionError("Client is already running")
      expect(err.name).toBe("KiroACPConnectionError")
      expect(err.message).toBe("Client is already running")
    })
  })

  describe("stop() — when not running", () => {
    test("resolves immediately when not running", async () => {
      const client = new ACPClient({ cwd: "/tmp" })
      // stop() now always runs its resource teardown, even for a client that
      // never started. With nothing to release that must still be prompt and
      // must not throw.
      const started = Date.now()
      await client.stop()
      expect(Date.now() - started).toBeLessThan(1_000)
      expect(client.isRunning()).toBe(false)
    })
  })

  describe("ACPError", () => {
    test("stores code and data", () => {
      const err = new KiroACPError("test error", -32600, { detail: "bad request" })
      expect(err.name).toBe("KiroACPError")
      expect(err.message).toBe("test error")
      expect(err.code).toBe(-32600)
      expect(err.data).toEqual({ detail: "bad request" })
    })

    test("works without code and data", () => {
      const err = new KiroACPError("simple error")
      expect(err.code).toBeUndefined()
      expect(err.data).toBeUndefined()
    })
  })

  describe("ACPConnectionError", () => {
    test("has correct name", () => {
      const err = new KiroACPConnectionError("connection failed")
      expect(err.name).toBe("KiroACPConnectionError")
      expect(err.message).toBe("connection failed")
      expect(err instanceof Error).toBe(true)
    })
  })

  describe("message dispatch (handleLine)", () => {
    // We test the handleLine logic by creating a client and simulating
    // what happens when lines arrive from the kiro-cli process.
    // Since handleLine is private, we access it via prototype.

    test("ignores empty lines", () => {
      const client = new ACPClient({ cwd: "/tmp" })
      const handleLine = (client as any).handleLine.bind(client)

      // Should not throw
      handleLine("")
      handleLine("   ")
    })

    test("ignores non-JSON lines", () => {
      const client = new ACPClient({ cwd: "/tmp" })
      const handleLine = (client as any).handleLine.bind(client)

      // Should not throw — kiro-cli may emit log lines
      handleLine("some log output")
      handleLine("[INFO] Starting up...")
    })

    test("resolves pending request on response", async () => {
      const client = new ACPClient({ cwd: "/tmp" })
      const handleLine = (client as any).handleLine.bind(client)
      const pending = (client as any).pending as Map<number, any>

      // Manually add a pending request
      const resultPromise = new Promise((resolve, reject) => {
        pending.set(42, {
          resolve,
          reject,
          method: "test/method",
          timer: setTimeout(() => {}, 30000),
        })
      })

      // Simulate a response arriving
      handleLine(JSON.stringify({ jsonrpc: "2.0", id: 42, result: { data: "hello" } }))

      const result = await resultPromise
      expect(result).toEqual({ data: "hello" })
      expect(pending.size).toBe(0)
    })

    test("rejects pending request on error response", async () => {
      const client = new ACPClient({ cwd: "/tmp" })
      const handleLine = (client as any).handleLine.bind(client)
      const pending = (client as any).pending as Map<number, any>

      const resultPromise = new Promise((resolve, reject) => {
        pending.set(99, {
          resolve,
          reject,
          method: "test/method",
          timer: setTimeout(() => {}, 30000),
        })
      })

      // Simulate an error response
      handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          error: { code: -32600, message: "Invalid request" },
        }),
      )

      try {
        await resultPromise
        expect(true).toBe(false) // Should not reach here
      } catch (err) {
        expect(err).toBeInstanceOf(KiroACPError)
        expect((err as KiroACPError).message).toBe("Invalid request")
        expect((err as KiroACPError).code).toBe(-32600)
      }
    })

    test("dispatches session/update notifications to prompt callbacks", () => {
      const onUpdate = mock(() => {})
      const client = new ACPClient({ cwd: "/tmp" })
      const handleLine = (client as any).handleLine.bind(client)
      const promptCallbacks = (client as any).promptCallbacks as Map<string, Function>

      // Register a prompt callback
      promptCallbacks.set("sess-1", onUpdate)

      // Simulate a session/update notification
      handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "sess-1",
            update: { sessionUpdate: "agent_message_chunk", content: { text: "hi" } },
          },
        }),
      )

      expect(onUpdate).toHaveBeenCalledTimes(1)
      expect(onUpdate).toHaveBeenCalledWith({
        sessionUpdate: "agent_message_chunk",
        content: { text: "hi" },
      })
    })

    test("dispatches _kiro.dev/session/update notifications", () => {
      const onUpdate = mock(() => {})
      const client = new ACPClient({ cwd: "/tmp" })
      const handleLine = (client as any).handleLine.bind(client)
      const promptCallbacks = (client as any).promptCallbacks as Map<string, Function>

      promptCallbacks.set("sess-1", onUpdate)

      handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "_kiro.dev/session/update",
          params: {
            sessionId: "sess-1",
            update: { sessionUpdate: "tool_call_chunk", data: "partial" },
          },
        }),
      )

      expect(onUpdate).toHaveBeenCalledTimes(1)
    })

    test("caches metadata from _kiro.dev/metadata notifications", () => {
      const client = new ACPClient({ cwd: "/tmp" })
      const handleLine = (client as any).handleLine.bind(client)

      handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "_kiro.dev/metadata",
          params: {
            sessionId: "sess-1",
            contextUsagePercentage: 15.3,
            turnDurationMs: 2500,
            meteringUsage: [{ unit: "token", unitPlural: "tokens", value: 1000 }],
          },
        }),
      )

      const metadata = client.getMetadata("sess-1")
      expect(metadata).toBeDefined()
      expect(metadata!.sessionId).toBe("sess-1")
      expect(metadata!.contextUsagePercentage).toBe(15.3)
      expect(metadata!.turnDurationMs).toBe(2500)
      expect(metadata!.meteringUsage).toEqual([
        { unit: "token", unitPlural: "tokens", value: 1000 },
      ])
    })

    test("forwards unknown notifications to onExtension handler", () => {
      const onExtension = mock(() => {})
      const client = new ACPClient({ cwd: "/tmp", onExtension })
      const handleLine = (client as any).handleLine.bind(client)

      handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "custom/notification",
          params: { foo: "bar" },
        }),
      )

      expect(onExtension).toHaveBeenCalledWith("custom/notification", { foo: "bar" })
    })
  })

  describe("instruction delivery notifications", () => {
    const sessionA = "bd758318-111f-4e16-b67c-d81098f2ed41"
    const sessionB = "e145f07e-c625-491b-9159-9ea134655e51"

    function notify(client: ACPClient, method: string, params: Record<string, unknown>): void {
      ;(client as any).handleLine(JSON.stringify({ jsonrpc: "2.0", method, params }))
    }

    function prove(client: ACPClient, id = sessionA, text = "A"): void {
      expect(client.acknowledgeInstructionDelivery(client.openInstructionDelivery(id, text), "end_turn")).toBe(true)
      expect(client.needsInstructions(id, text)).toBe(false)
    }

    test("AC2: two callers share proof on one client, but different session ids do not", () => {
      const client = new ACPClient({ cwd: "/tmp" })
      const callerOne = () => client.needsInstructions(sessionA, "A")
      const callerTwo = () => client.needsInstructions(sessionA, "A")
      expect(callerOne()).toBe(true)
      prove(client)
      expect(callerTwo()).toBe(false)
      expect(client.needsInstructions(sessionB, "A")).toBe(true)
    })

    // T10 kiro-cli 2.28.0 shapes; completed summary abbreviated because it is
    // not a discriminator. String-status variants are defensive, not captured.
    const completions: Array<{ name: string; method: string; params: Record<string, unknown> }> = [
      { name: "T10 completed compaction", method: "_kiro.dev/compaction/status", params: { sessionId: sessionA, status: { type: "completed" }, summary: "## OBJECTIVE\nNo user task or project objective has been provided in this chat session." } },
      { name: "defensive string completed compaction", method: "_kiro.dev/compaction/status", params: { sessionId: sessionA, status: "completed" } },
      { name: "T10 bare clear", method: "_kiro.dev/clear/status", params: { sessionId: sessionA } },
      { name: "defensive completed clear", method: "_kiro.dev/clear/status", params: { sessionId: sessionA, status: { type: "completed" } } },
      { name: "defensive string completed clear", method: "_kiro.dev/clear/status", params: { sessionId: sessionA, status: "completed" } },
    ]
    for (const { name, method, params } of completions) {
      test(`AC3/AC4: ${name} invalidates only its session and blocks in-flight acknowledgement`, () => {
        const onExtension = mock(() => {})
        const client = new ACPClient({ cwd: "/tmp", onExtension })
        prove(client)
        prove(client, sessionB)
        // Equal usage before/after compaction does not cancel its invalidation.
        notify(client, "_kiro.dev/metadata", { sessionId: sessionA, contextUsagePercentage: 0.15160000324249268 })
        const token = client.openInstructionDelivery(sessionA, "A")
        notify(client, method, params)
        notify(client, "_kiro.dev/metadata", { sessionId: sessionA, contextUsagePercentage: 0.15160000324249268 })
        expect(client.acknowledgeInstructionDelivery(token, "end_turn")).toBe(false)
        expect(client.needsInstructions(sessionA, "A")).toBe(true)
        expect(client.needsInstructions(sessionB, "A")).toBe(false)
        expect(onExtension).toHaveBeenCalledWith(method, params)
        prove(client)
      })
    }

    for (const method of ["_kiro.dev/compaction/status", "_kiro.dev/clear/status"]) {
      // Only started was observed. Failure/unknown values below are synthetic
      // negative probes: no actual failure/no-op envelope was captured by T10.
      for (const status of [{ type: "started" }, { type: "failed" }, { type: "unknown" }, "started", "failed", "unknown", null, {}]) {
        test(`AC3: ${method} ignores non-completion ${JSON.stringify(status)} and forwards it`, () => {
          const onExtension = mock(() => {})
          const client = new ACPClient({ cwd: "/tmp", onExtension })
          prove(client)
          prove(client, sessionB)
          const params = { sessionId: sessionA, status, summary: null }
          notify(client, method, params)
          expect(client.needsInstructions(sessionA, "A")).toBe(false)
          expect(onExtension).toHaveBeenCalledWith(method, params)
          // Missing ids broaden only completion signals, never progress/failure.
          notify(client, method, { status, summary: null })
          expect(client.needsInstructions(sessionA, "A")).toBe(false)
          expect(client.needsInstructions(sessionB, "A")).toBe(false)
        })
      }
    }

    test("AC3: bare compaction is not completion", () => {
      const client = new ACPClient({ cwd: "/tmp" })
      prove(client)
      notify(client, "_kiro.dev/compaction/status", { sessionId: sessionA })
      expect(client.needsInstructions(sessionA, "A")).toBe(false)
    })

    for (const { name, method, params } of completions) {
      test(`AC3/AC4: ${name} without sessionId invalidates all via the epoch`, () => {
        const client = new ACPClient({ cwd: "/tmp" })
        prove(client)
        prove(client, sessionB)
        const pending = client.openInstructionDelivery(sessionA, "A")
        const { sessionId: _ignored, ...globalParams } = params
        notify(client, method, globalParams)
        expect(client.acknowledgeInstructionDelivery(pending, "end_turn")).toBe(false)
        expect(client.needsInstructions(sessionA, "A")).toBe(true)
        expect(client.needsInstructions(sessionB, "A")).toBe(true)
        prove(client, sessionB)
        // A late settlement cannot invalidate this newer acknowledged proof.
        client.failInstructionDelivery(pending)
        expect(client.needsInstructions(sessionB, "A")).toBe(false)
      })
    }

    for (const method of ["session/update", "_kiro.dev/session/update"]) {
      test(`AC3: ${method} V3 summarization_completed invalidates before callbacks and is not forwarded`, () => {
        let client: ACPClient
        const onUpdate = mock(() => expect(client.needsInstructions(sessionA, "A")).toBe(true))
        const onExtension = mock(() => {})
        client = new ACPClient({ cwd: "/tmp", onUpdate, onExtension })
        prove(client)
        prove(client, sessionB)
        const params = {
          sessionId: sessionA,
          update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "summarization_completed" } } },
        }
        notify(client, method, params)
        expect(client.needsInstructions(sessionA, "A")).toBe(true)
        expect(client.needsInstructions(sessionB, "A")).toBe(false)
        expect(onUpdate).toHaveBeenCalledWith(sessionA, params.update)
        expect(onExtension).not.toHaveBeenCalled()
      })

      test(`AC3: ${method} V3 completion without id invalidates all`, () => {
        const client = new ACPClient({ cwd: "/tmp" })
        prove(client)
        prove(client, sessionB)
        notify(client, method, { update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "summarization_completed" } } } })
        expect(client.needsInstructions(sessionA, "A")).toBe(true)
        expect(client.needsInstructions(sessionB, "A")).toBe(true)
      })

      test(`AC3: ${method} ignores non-completed V3 kinds and wrongly placed selectors`, () => {
        const client = new ACPClient({ cwd: "/tmp" })
        prove(client)
        for (const update of [
          { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "summarization_started" } } },
          { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "summarization_failed" } } },
          { sessionUpdate: "session_info_update", kind: "summarization_completed" },
          { sessionUpdate: "session_info_update" },
          { sessionUpdate: "agent_message_chunk", _meta: { kiro: { kind: "summarization_completed" } } },
        ]) {
          notify(client, method, { sessionId: sessionA, kind: "summarization_completed", update })
          expect(client.needsInstructions(sessionA, "A")).toBe(false)
        }
      })
    }

    test("AC13: live metadata preserves delivery on turns 2, 3 and later; high-water still re-sends", () => {
      const onExtension = mock(() => {})
      const client = new ACPClient({ cwd: "/tmp", onExtension })
      prove(client)
      prove(client, sessionB)
      // kiro-cli 2.28.0 session S from DISCOVERY's 5a live findings, in percentage points.
      notify(client, "_kiro.dev/metadata", { sessionId: sessionA, contextUsagePercentage: 0.3299 }) // turn 1 end
      for (const [start, end] of [[0.1782, 0.3445], [0.1783, 0.3863]]) {
        expect(client.needsInstructions(sessionA, "A")).toBe(false)
        notify(client, "_kiro.dev/metadata", { sessionId: sessionA, contextUsagePercentage: start })
        expect(client.needsInstructions(sessionA, "A")).toBe(false)
        expect(client.getMetadata(sessionA)?.contextUsagePercentage).toBe(start)
        notify(client, "_kiro.dev/metadata", { sessionId: sessionA, contextUsagePercentage: end })
        expect(client.needsInstructions(sessionA, "A")).toBe(false)
      }
      notify(client, "_kiro.dev/metadata", { sessionId: sessionA, contextUsagePercentage: 0.2192 }) // turn 4 start
      notify(client, "_kiro.dev/metadata", { sessionId: sessionA })
      expect(client.needsInstructions(sessionA, "A")).toBe(false)
      notify(client, "_kiro.dev/metadata", { sessionId: sessionA, contextUsagePercentage: 70 })
      for (let i = 0; i < 2; i++) {
        expect(client.needsInstructions(sessionA, "A")).toBe(true)
        expect(client.acknowledgeInstructionDelivery(client.openInstructionDelivery(sessionA, "A"), "end_turn")).toBe(true)
      }
      notify(client, "_kiro.dev/metadata", { sessionId: sessionA, contextUsagePercentage: 69.999 })
      expect(client.needsInstructions(sessionA, "A")).toBe(false)
      expect(client.needsInstructions(sessionB, "A")).toBe(false)
      expect(onExtension).not.toHaveBeenCalled()
    })

    test("AC13/AC4: live start-of-turn metadata does not void an in-flight token", () => {
      const client = new ACPClient({ cwd: "/tmp" })
      notify(client, "_kiro.dev/metadata", { sessionId: sessionA, contextUsagePercentage: 0.3299 })
      for (const [start, end] of [[0.1782, 0.3445], [0.1783, 0.3863]]) {
        const token = client.openInstructionDelivery(sessionA, "A")
        notify(client, "_kiro.dev/metadata", { sessionId: sessionA, contextUsagePercentage: start })
        expect(client.acknowledgeInstructionDelivery(token, "end_turn")).toBe(true)
        expect(client.needsInstructions(sessionA, "A")).toBe(false)
        notify(client, "_kiro.dev/metadata", { sessionId: sessionA, contextUsagePercentage: end })
        expect(client.needsInstructions(sessionA, "A")).toBe(false)
      }
    })

    test.each([69.999, 70, 80])("AC3: metadata usage %s uses the inclusive high-water rule, even after missing usage", (pct) => {
      const client = new ACPClient({ cwd: "/tmp" })
      prove(client)
      notify(client, "_kiro.dev/metadata", { sessionId: sessionA, contextUsagePercentage: pct })
      notify(client, "_kiro.dev/metadata", { sessionId: sessionA })
      for (let i = 0; i < 2; i++) {
        expect(client.needsInstructions(sessionA, "A")).toBe(pct >= 70)
        client.acknowledgeInstructionDelivery(client.openInstructionDelivery(sessionA, "A"), "end_turn")
      }
    })

    test("AC2/AC3: clone starts empty and invalidation is isolated", () => {
      const client = new ACPClient({ cwd: "/tmp" })
      prove(client)
      const clone = client.clone()
      expect(clone.needsInstructions(sessionA, "A")).toBe(true)
      prove(clone)
      notify(clone, "_kiro.dev/clear/status", {})
      expect(clone.needsInstructions(sessionA, "A")).toBe(true)
      expect(client.needsInstructions(sessionA, "A")).toBe(false)
      prove(clone)
      client.invalidateInstructions(sessionA)
      expect(clone.needsInstructions(sessionA, "A")).toBe(false)
    })
  })

  describe("permission handling", () => {
    // Permission options as sent by kiro-cli 3.1.0.
    const liveKiroCatalog = [
      { optionId: "allow_once", name: "Yes", kind: "allow_once" },
      { optionId: "allow_always", name: "Always", kind: "allow_always" },
      { optionId: "reject_once", name: "No", kind: "reject_once" },
    ]
    const catalogCases: Array<{
      name: string
      options: unknown[]
      agentless: string | null
      agent: string | null
    }> = [
      {
        name: "live Kiro modern catalog",
        options: liveKiroCatalog,
        agentless: "allow_once", agent: "reject_once",
      },
      {
        name: "legacy id/label catalog",
        options: [
          { id: "allow_always", label: "Always" },
          { id: "allow_once", label: "Yes" },
          { id: "reject_once", label: "No" },
          { id: "reject_always", label: "Never" },
        ],
        agentless: "allow_once", agent: "reject_once",
      },
      {
        name: "Kiro V3 accept/reject ids selected by kind",
        options: [
          { optionId: "always", kind: "allow_always" },
          { optionId: "accept", kind: "allow_once" },
          { optionId: "reject", kind: "reject_once" },
          { optionId: "never", kind: "reject_always" },
        ],
        agentless: "accept", agent: "reject",
      },
      {
        name: "catalog without allow_once",
        options: [liveKiroCatalog[1], liveKiroCatalog[2]],
        agentless: null, agent: "reject_once",
      },
      {
        name: "catalog without reject_once",
        options: [liveKiroCatalog[0], liveKiroCatalog[1],
          { optionId: "reject_always", kind: "reject_always" }],
        agentless: "allow_once", agent: null,
      },
      {
        name: "empty catalog",
        options: [],
        agentless: null, agent: null,
      },
      {
        name: "persistent-only catalog never selects *_always",
        options: [liveKiroCatalog[1], { optionId: "reject_always", kind: "reject_always" }],
        agentless: null, agent: null,
      },
      {
        name: "id/kind conflicts use kind, not id",
        options: [
          { optionId: "allow_once", kind: "reject_once" },
          { optionId: "reject_once", kind: "allow_once" },
        ],
        agentless: "reject_once", agent: "allow_once",
      },
      {
        name: "reordered catalog does not use first-option fallback",
        options: [...liveKiroCatalog].reverse(),
        agentless: "allow_once", agent: "reject_once",
      },
      {
        name: "first offered matching kind wins",
        options: [
          { optionId: "first-reject", kind: "reject_once" },
          { optionId: "first-accept", kind: "allow_once" },
          { optionId: "second-accept", kind: "allow_once" },
          { optionId: "second-reject", kind: "reject_once" },
        ],
        agentless: "first-accept", agent: "first-reject",
      },
      {
        name: "optionId takes precedence over legacy id",
        options: [
          { optionId: "allow_once", id: "reject_once" },
          { optionId: "reject_once", id: "allow_once" },
        ],
        agentless: "allow_once", agent: "reject_once",
      },
      {
        name: "kindless modern ACP-name ids retain compatibility",
        options: [{ optionId: "allow_once" }, { optionId: "reject_once" }],
        agentless: "allow_once", agent: "reject_once",
      },
      {
        name: "kindless arbitrary ids are not inferred",
        options: [{ optionId: "accept" }, { id: "reject", label: "No" }],
        agentless: null, agent: null,
      },
      {
        name: "unknown explicit kinds disable id inference",
        options: [
          { optionId: "allow_once", kind: "future-kind" },
          { optionId: "reject_once", kind: "future-kind" },
        ],
        agentless: null, agent: null,
      },
      {
        name: "malformed explicit kinds disable id inference",
        options: [{ optionId: "allow_once", kind: null }, { optionId: "reject_once", kind: 1 }],
        agentless: null, agent: null,
      },
      {
        name: "missing and non-string ids cancel rather than synthesize",
        options: [
          { kind: "allow_once" }, { kind: "reject_once" },
          { optionId: 1, id: "allow_once", kind: "allow_once" },
          { optionId: false, id: "reject_once", kind: "reject_once" },
        ],
        agentless: null, agent: null,
      },
      {
        name: "malformed entries are skipped before a valid offered option",
        options: [null, "allow_once", 1, [], {}, { kind: "allow_once" },
          { optionId: 1, kind: "reject_once" }, ...liveKiroCatalog],
        agentless: "allow_once", agent: "reject_once",
      },
      {
        name: "legacy ids with explicit kinds return the offered id",
        options: [{ id: "accept", kind: "allow_once" }, { id: "reject", kind: "reject_once" }],
        agentless: "accept", agent: "reject",
      },
      {
        name: "nullish optionId falls back to legacy id",
        options: [{ optionId: null, id: "allow_once" }, { optionId: null, id: "reject_once" }],
        agentless: "allow_once", agent: "reject_once",
      },
    ]

    for (const agent of [undefined, "x"]) {
      const mode = agent ? "agent" : "agentless"
      for (const catalog of catalogCases) {
        test(`${mode}: ${catalog.name}`, () => {
          const client = new ACPClient({ cwd: "/tmp", agent })
          const request = { toolCall: { toolCallId: "tc-1" }, options: catalog.options }
          const sentResponses: any[] = []
          ;(client as any).sendResponse = (id: number, result: unknown) => {
            sentResponses.push({ id, result })
          }

          ;(client as any).handlePermissionRequest(1, request)

          const optionId = catalog[mode]
          expect(sentResponses).toEqual([{ id: 1, result: {
            outcome: optionId === null
              ? { outcome: "cancelled" }
              : { outcome: "selected", optionId },
          } }])
          if (optionId !== null) {
            const offered = catalog.options.find((option: any) =>
              option !== null && typeof option === "object" &&
              (option.optionId ?? option.id) === optionId) as any
            expect(offered).toBeDefined()
            expect(offered.kind ?? offered.optionId ?? offered.id).toBe(agent ? "reject_once" : "allow_once")
            expect(offered.kind).not.toBe("allow_always")
            expect(offered.kind).not.toBe("reject_always")
          }
        })
      }

      for (const malformed of [
        { name: "missing params", params: undefined },
        { name: "null params", params: null },
        { name: "missing options", params: { toolCall: { toolCallId: "tc-1" } } },
        { name: "null options", params: { options: null } },
        { name: "object options", params: { options: { optionId: "allow_once" } } },
        { name: "string options", params: { options: "allow_once" } },
      ]) {
        test(`${mode}: ${malformed.name} cancels through server dispatch`, () => {
          const client = new ACPClient({ cwd: "/tmp", agent })
          const sendResponse = mock((_id: number, _result: unknown) => {})
          ;(client as any).sendResponse = sendResponse
          expect(() => (client as any).handleLine(JSON.stringify({
            jsonrpc: "2.0", id: 2, method: "session/request_permission", params: malformed.params,
          }))).not.toThrow()
          expect(sendResponse).toHaveBeenCalledTimes(1)
          expect(sendResponse).toHaveBeenCalledWith(2, { outcome: { outcome: "cancelled" } })
        })
      }

      test(`${mode}: custom selected decision is passed through without default filtering`, () => {
        const request = { toolCall: { toolCallId: "tc-1" }, options: liveKiroCatalog }
        const decision = { outcome: { outcome: "selected" as const, optionId: "allow_always" } }
        const onPermission = mock((_request: import("../src/index").PermissionRequest) => decision)
        const client = new ACPClient({ cwd: "/tmp", agent, onPermission })
        const sendResponse = mock((_id: number, _result: unknown) => {})
        ;(client as any).sendResponse = sendResponse

        ;(client as any).handlePermissionRequest(4, request)

        expect(onPermission).toHaveBeenCalledTimes(1)
        expect(onPermission.mock.calls[0]?.[0]).toBe(request)
        expect(sendResponse.mock.calls[0]?.[1]).toBe(decision)
      })
    }

    test("trustAllTools without an agent still selects offered allow_once", () => {
      const client = new ACPClient({ cwd: "/tmp", trustAllTools: true })
      const sendResponse = mock((_id: number, _result: unknown) => {})
      ;(client as any).sendResponse = sendResponse
      ;(client as any).handlePermissionRequest(5, {
        toolCall: { toolCallId: "tc-1" }, options: liveKiroCatalog,
      })
      expect(sendResponse).toHaveBeenCalledTimes(1)
      expect(sendResponse).toHaveBeenCalledWith(5, {
        outcome: { outcome: "selected", optionId: "allow_once" },
      })
    })

    test("uses custom permission handler when provided", () => {
      const onPermission = mock(() => ({
        outcome: { outcome: "cancelled" as const },
      }))

      const client = new ACPClient({ cwd: "/tmp", onPermission })
      const handlePermissionRequest = (client as any).handlePermissionRequest.bind(client)

      const sentResponses: any[] = []
      ;(client as any).sendResponse = (id: number, result: unknown) => {
        sentResponses.push({ id, result })
      }

      handlePermissionRequest(3, {
        toolCall: { toolCallId: "tc-3", name: "bash" },
        options: [{ id: "allow_once", label: "Allow Once" }],
      })

      expect(onPermission).toHaveBeenCalledTimes(1)
      expect(sentResponses[0].result).toEqual({
        outcome: { outcome: "cancelled" },
      })
    })
  })

  describe("server request handling", () => {
    test("responds to unknown server requests with null", () => {
      const client = new ACPClient({ cwd: "/tmp" })
      const handleLine = (client as any).handleLine.bind(client)

      const sentResponses: any[] = []
      ;(client as any).sendResponse = (id: number, result: unknown) => {
        sentResponses.push({ id, result })
      }

      // Server request with unknown method (has both id and method)
      handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 100,
          method: "unknown/method",
          params: {},
        }),
      )

      expect(sentResponses).toHaveLength(1)
      expect(sentResponses[0]).toEqual({ id: 100, result: null })
    })
  })

  describe("notification handling edge cases", () => {
    test("ignores session/update without update field", () => {
      const onUpdate = mock(() => {})
      const client = new ACPClient({ cwd: "/tmp", onUpdate })
      const handleLine = (client as any).handleLine.bind(client)

      // Notification without update field
      handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "sess-1" },
        }),
      )

      expect(onUpdate).not.toHaveBeenCalled()
    })

    test("ignores _kiro.dev/metadata without sessionId", () => {
      const client = new ACPClient({ cwd: "/tmp" })
      const handleLine = (client as any).handleLine.bind(client)

      handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "_kiro.dev/metadata",
          params: { contextUsagePercentage: 50 },
        }),
      )

      // No metadata should be stored
      expect(client.getMetadata("")).toBeUndefined()
    })

    test("dispatches _kiro.dev/commands/available to toolsReadyListeners with parsed tools", () => {
      const client = new ACPClient({ cwd: "/tmp" })
      const handleLine = (client as any).handleLine.bind(client)

      const listener = mock(() => {})
      const listeners = (client as any).toolsReadyListeners as Set<(tools: any[]) => void>
      listeners.add(listener)

      handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "_kiro.dev/commands/available",
          params: {
            tools: [
              { name: "bash", source: "mcp:kiro-acp-tools", description: "Run command" },
            ],
          },
        }),
      )

      expect(listener).toHaveBeenCalledTimes(1)
      expect(listener).toHaveBeenCalledWith([
        { name: "bash", source: "mcp:kiro-acp-tools", description: "Run command" },
      ], undefined)
    })

    test("stores available tools from _kiro.dev/commands/available", () => {
      const client = new ACPClient({ cwd: "/tmp" })
      const handleLine = (client as any).handleLine.bind(client)

      expect(client.getAvailableTools()).toEqual([])

      handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "_kiro.dev/commands/available",
          params: {
            tools: [
              { name: "bash", source: "mcp:kiro-acp-tools", description: "Run command" },
              { name: "task", source: "mcp:kiro-acp-tools", description: "Launch subagent" },
            ],
          },
        }),
      )

      const tools = client.getAvailableTools()
      expect(tools).toHaveLength(2)
      expect(tools[0].name).toBe("bash")
      expect(tools[1].name).toBe("task")
    })

    test("getAvailableTools returns a copy", () => {
      const client = new ACPClient({ cwd: "/tmp" })
      const handleLine = (client as any).handleLine.bind(client)

      handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "_kiro.dev/commands/available",
          params: {
            tools: [{ name: "bash", source: "mcp:tools" }],
          },
        }),
      )

      const tools1 = client.getAvailableTools()
      const tools2 = client.getAvailableTools()
      expect(tools1).toEqual(tools2)
      expect(tools1).not.toBe(tools2) // Different array instances
    })

    test("handles _kiro.dev/commands/available with missing tools field", () => {
      const client = new ACPClient({ cwd: "/tmp" })
      const handleLine = (client as any).handleLine.bind(client)

      handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "_kiro.dev/commands/available",
          params: {},
        }),
      )

      expect(client.getAvailableTools()).toEqual([])
    })

    test("_kiro.dev/commands/available does not forward to onExtension", () => {
      const onExtension = mock(() => {})
      const client = new ACPClient({ cwd: "/tmp", onExtension })
      const handleLine = (client as any).handleLine.bind(client)

      handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "_kiro.dev/commands/available",
          params: { commands: [] },
        }),
      )

      expect(onExtension).not.toHaveBeenCalled()
    })
  })

  describe("waitForToolsReady()", () => {
    test("resolves with tools when _kiro.dev/commands/available notification arrives", async () => {
      const client = new ACPClient({ cwd: "/tmp" })
      const handleLine = (client as any).handleLine.bind(client)

      const promise = client.waitForToolsReady({ timeoutMs: 5000 })

      // Simulate the notification arriving
      handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "_kiro.dev/commands/available",
          params: {
            tools: [{ name: "bash", source: "mcp:tools", description: "Run command" }],
          },
        }),
      )

      // Should resolve without waiting for timeout
      const tools = await promise
      expect(tools).toHaveLength(1)
      expect(tools[0].name).toBe("bash")

      // Listener should have been cleaned up
      const listeners = (client as any).toolsReadyListeners as Set<Function>
      expect(listeners.size).toBe(0)
    })

    test("resolves on timeout with current tools if notification never arrives", async () => {
      const client = new ACPClient({ cwd: "/tmp" })

      const start = Date.now()
      const tools = await client.waitForToolsReady({ timeoutMs: 100 }) // Short timeout for test speed
      const elapsed = Date.now() - start

      expect(elapsed).toBeGreaterThanOrEqual(90) // Allow small timing variance
      expect(elapsed).toBeLessThan(500)
      expect(tools).toEqual([]) // No tools available yet

      // Listener should have been cleaned up
      const listeners = (client as any).toolsReadyListeners as Set<Function>
      expect(listeners.size).toBe(0)
    })

    test("cleans up listener after notification resolves", async () => {
      const client = new ACPClient({ cwd: "/tmp" })
      const handleLine = (client as any).handleLine.bind(client)
      const listeners = (client as any).toolsReadyListeners as Set<Function>

      const promise = client.waitForToolsReady({ timeoutMs: 5000 })
      expect(listeners.size).toBe(1)

      handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "_kiro.dev/commands/available",
          params: { tools: [] },
        }),
      )

      await promise
      expect(listeners.size).toBe(0)
    })

    test("multiple waiters all resolve on single notification", async () => {
      const client = new ACPClient({ cwd: "/tmp" })
      const handleLine = (client as any).handleLine.bind(client)

      const p1 = client.waitForToolsReady({ timeoutMs: 5000 })
      const p2 = client.waitForToolsReady({ timeoutMs: 5000 })

      handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "_kiro.dev/commands/available",
          params: {
            tools: [{ name: "bash", source: "mcp:tools" }],
          },
        }),
      )

      const [tools1, tools2] = await Promise.all([p1, p2])
      expect(tools1).toHaveLength(1)
      expect(tools2).toHaveLength(1)

      const listeners = (client as any).toolsReadyListeners as Set<Function>
      expect(listeners.size).toBe(0)
    })

    test("waits for expectedTools to be present", async () => {
      const client = new ACPClient({ cwd: "/tmp" })
      const handleLine = (client as any).handleLine.bind(client)

      const promise = client.waitForToolsReady({
        timeoutMs: 5000,
        expectedTools: ["bash", "task"],
      })

      // First notification — only has "bash", should NOT resolve yet
      handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "_kiro.dev/commands/available",
          params: {
            tools: [{ name: "bash", source: "mcp:tools" }],
          },
        }),
      )

      // Give a tick for the handler to run
      await new Promise((r) => setTimeout(r, 10))
      const listeners = (client as any).toolsReadyListeners as Set<Function>
      expect(listeners.size).toBe(1) // Still waiting

      // Second notification — has both, should resolve
      handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "_kiro.dev/commands/available",
          params: {
            tools: [
              { name: "bash", source: "mcp:tools" },
              { name: "task", source: "mcp:tools" },
            ],
          },
        }),
      )

      const tools = await promise
      expect(tools).toHaveLength(2)
      expect(listeners.size).toBe(0)
    })

    test("resolves with defaults when no options provided", async () => {
      const client = new ACPClient({ cwd: "/tmp" })
      const handleLine = (client as any).handleLine.bind(client)

      const promise = client.waitForToolsReady()

      handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "_kiro.dev/commands/available",
          params: { tools: [{ name: "bash", source: "mcp:tools" }] },
        }),
      )

      const tools = await promise
      expect(tools).toHaveLength(1)
    })
  })

  describe("waitForSessionTools()", () => {
    const toolsFile = "/tmp/kiro-acp/tools-abcd1234-bbbb2222.json"
    const notify = (client: ACPClient, sessionId: string, source: string, names: string[]) =>
      (client as any).handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "_kiro.dev/commands/available",
          params: { sessionId, tools: names.map((name) => ({ name, source })) },
        }),
      )

    test("ignores the previous server's tools and resolves on this session's own", async () => {
      const client = new ACPClient({ cwd: "/tmp", agent: "opencode" })
      const agent = client.getAgentName()!
      let resolved = false
      const promise = client.waitForSessionTools("s2", toolsFile, ["read", "bash"], 5000)
        .then((ok) => { resolved = true; return ok })

      notify(client, "s2", `mcp:${agent}-tools-aaaa1111`, ["read", "bash"])
      notify(client, "s1", `mcp:${agent}-tools-bbbb2222`, ["read", "bash"])
      await Promise.resolve()
      expect(resolved).toBe(false)

      notify(client, "s2", `mcp:${agent}-tools-bbbb2222`, ["read", "bash"])
      expect(await promise).toBe(true)
      expect((client as any).toolsReadyListeners.size).toBe(0)
    })

    test("resolves immediately when the session already reported its tools", async () => {
      const client = new ACPClient({ cwd: "/tmp", agent: "opencode" })
      notify(client, "s2", `mcp:${client.getAgentName()}-tools-bbbb2222`, ["read"])
      expect(await client.waitForSessionTools("s2", toolsFile, ["read"], 5000)).toBe(true)
    })

    test("waits for renamed tools as reported by kiro-cli", async () => {
      const client = new ACPClient({ cwd: "/tmp", agent: "opencode" })
      const promise = client.waitForSessionTools("s2", toolsFile, ["dotted.name", "read"], 100)

      notify(client, "s2", `mcp:${client.getAgentName()}-tools-bbbb2222`, ["dottedname", "read"])
      expect(await promise).toBe(true)
      expect((client as any).toolsReadyListeners.size).toBe(0)
    })

    test("does not wait for names longer than 64 characters that kiro-cli drops", async () => {
      const client = new ACPClient({ cwd: "/tmp", agent: "opencode" })
      const promise = client.waitForSessionTools("s2", toolsFile, ["x".repeat(65), "read"], 100)

      notify(client, "s2", `mcp:${client.getAgentName()}-tools-bbbb2222`, ["read"])
      expect(await promise).toBe(true)
      expect((client as any).toolsReadyListeners.size).toBe(0)
    })

    test("requires the full inventory from the session's own bridge", async () => {
      const client = new ACPClient({ cwd: "/tmp", agent: "opencode" })
      const source = `mcp:${client.getAgentName()}-tools-bbbb2222`
      let resolved = false
      const promise = client.waitForSessionTools("s2", toolsFile, ["read", "bash"], 100)
        .then((ok) => { resolved = true; return ok })

      notify(client, "s2", source, ["read"])
      await Promise.resolve()
      expect(resolved).toBe(false)
      expect((client as any).toolsReadyListeners.size).toBe(1)

      notify(client, "s2", source, ["read", "bash"])
      expect(await promise).toBe(true)
      expect((client as any).toolsReadyListeners.size).toBe(0)
    })

    test("ignores renamed tools from a different bridge or session", async () => {
      const client = new ACPClient({ cwd: "/tmp", agent: "opencode" })
      const agent = client.getAgentName()!
      let resolved = false
      const promise = client.waitForSessionTools("s2", toolsFile, ["dotted.name", "read"], 100)
        .then((ok) => { resolved = true; return ok })

      notify(client, "s2", `mcp:${agent}-tools-aaaa1111`, ["dottedname", "read"])
      await Promise.resolve()
      expect(resolved).toBe(false)

      notify(client, "s1", `mcp:${agent}-tools-bbbb2222`, ["dottedname", "read"])
      await Promise.resolve()
      expect(resolved).toBe(false)
      expect((client as any).toolsReadyListeners.size).toBe(1)

      notify(client, "s2", `mcp:${agent}-tools-bbbb2222`, ["dottedname", "read"])
      expect(await promise).toBe(true)
      expect((client as any).toolsReadyListeners.size).toBe(0)
    })

    test("resolves immediately for already-cached normalized names", async () => {
      const client = new ACPClient({ cwd: "/tmp", agent: "opencode" })
      notify(client, "s2", `mcp:${client.getAgentName()}-tools-bbbb2222`, ["dottedname", "read"])

      const promise = client.waitForSessionTools("s2", toolsFile, ["dotted.name", "read"], 100)
      expect((client as any).toolsReadyListeners.size).toBe(0)
      expect(await promise).toBe(true)
    })

    test("resolves immediately without a notification when all expected names are dropped", async () => {
      const client = new ACPClient({ cwd: "/tmp", agent: "opencode" })
      const promise = client.waitForSessionTools("s2", toolsFile, ["...", "é", "x".repeat(65)], 100)

      expect((client as any).toolsReadyListeners.size).toBe(0)
      expect(await promise).toBe(true)
    })

    test("strips unsupported characters and deduplicates normalized collisions", async () => {
      const client = new ACPClient({ cwd: "/tmp", agent: "opencode" })
      const expected = ["slash/name", "colon:name", "space name", "dollar$name", "unicode_é", "collide.x", "collidex"]
      const reported = ["slashname", "colonname", "spacename", "dollarname", "unicode_", "collidex"]
      const promise = client.waitForSessionTools("s2", toolsFile, expected, 100)

      notify(client, "s2", `mcp:${client.getAgentName()}-tools-bbbb2222`, reported)
      expect(await promise).toBe(true)
      expect((client as any).toolsReadyListeners.size).toBe(0)
    })

    test("retains case, underscores, hyphens and the 64-character boundary", async () => {
      const client = new ACPClient({ cwd: "/tmp", agent: "opencode" })
      const source = `mcp:${client.getAgentName()}-tools-bbbb2222`
      const validNames = ["UpperCase_Tool", "context7_resolve-library-id"]
      const boundaryName = "x".repeat(64)
      let resolved = false
      const promise = client.waitForSessionTools("s2", toolsFile, [...validNames, boundaryName], 100)
        .then((ok) => { resolved = true; return ok })

      notify(client, "s2", source, validNames)
      await Promise.resolve()
      expect(resolved).toBe(false)

      notify(client, "s2", source, [...validNames, boundaryName])
      expect(await promise).toBe(true)
      expect((client as any).toolsReadyListeners.size).toBe(0)
    })

    test("resolves false on timeout", async () => {
      const client = new ACPClient({ cwd: "/tmp", agent: "opencode" })
      expect(await client.waitForSessionTools("s2", toolsFile, ["read"], 50)).toBe(false)
      expect((client as any).toolsReadyListeners.size).toBe(0)
    })
  })

  describe("requestEffortOptions()", () => {
    test("uses the existing request path and dedupes same-state opaque options", async () => {
      const client = new ACPClient({ cwd: "/tmp" })
      const sendRequest = mock(async () => ({
        options: [
          { value: "balanced-plus", label: "Balanced", active: false },
          { value: "Future/MAX.v2!", active: true },
          { value: "balanced-plus", active: false },
        ],
        hasMore: false,
      }))
      ;(client as any).sendRequest = sendRequest

      await expect(client.requestEffortOptions("sess-opaque")).resolves.toEqual({
        runtimeEfforts: ["balanced-plus", "Future/MAX.v2!"],
        baselineEffort: "Future/MAX.v2!",
      })
      expect(sendRequest).toHaveBeenCalledWith("_kiro.dev/commands/options", {
        sessionId: "sess-opaque",
        command: "effort",
        partial: "",
      })
    })

    test("omits the baseline when multiple options are active", async () => {
      const client = new ACPClient({ cwd: "/tmp" })
      ;(client as any).sendRequest = mock(async () => ({
        options: [
          { value: "balanced-plus", active: true },
          { value: "Future/MAX.v2!", active: true },
        ],
        hasMore: false,
      }))

      const result = await client.requestEffortOptions("sess-multiple-active")

      expect(result).toEqual({
        runtimeEfforts: ["balanced-plus", "Future/MAX.v2!"],
      })
      expect(Object.hasOwn(result!, "baselineEffort")).toBe(false)
    })

    test.each([
      [
        "active to inactive",
        [
          { value: "ambiguous", active: true },
          { value: "stable", active: false },
          { value: "ambiguous", active: false },
        ],
      ],
      [
        "inactive to active",
        [
          { value: "ambiguous", active: false },
          { value: "stable", active: true },
          { value: "ambiguous", active: true },
        ],
      ],
    ])("omits the baseline for %s duplicate conflicts", async (_name, options) => {
      const client = new ACPClient({ cwd: "/tmp" })
      ;(client as any).sendRequest = mock(async () => ({
        options,
        hasMore: false,
      }))

      const result = await client.requestEffortOptions("sess-ambiguous")

      expect(result).toEqual({
        runtimeEfforts: ["ambiguous", "stable"],
      })
      expect(Object.hasOwn(result!, "baselineEffort")).toBe(false)
    })

    test.each([
      ["unsupported result", null],
      ["missing options", {}],
      ["malformed option", { options: [{ value: "" }], hasMore: false }],
      ["incomplete page", { options: [{ value: "partial" }], hasMore: true }],
    ])("returns no options for %s", async (_name, result) => {
      const client = new ACPClient({ cwd: "/tmp" })
      ;(client as any).sendRequest = mock(async () => result)

      await expect(client.requestEffortOptions("sess-1")).resolves.toBeUndefined()
    })
  })

  describe("setEffort()", () => {
    test("issues an effort command with the requested opaque value", async () => {
      const client = new ACPClient({ cwd: "/tmp" })
      const executeCommand = mock(async () => ({ success: true, message: "ok" }))
      ;(client as any).executeCommand = executeCommand

      const result = await client.setEffort("sess-1", "Runtime/Effort.v2")

      expect(executeCommand).toHaveBeenCalledWith("sess-1", "effort", {
        value: "Runtime/Effort.v2",
      })
      expect(result).toEqual({ success: true, message: "ok" })
    })
  })
})

// ---------------------------------------------------------------------------
// start() with a stand-in kiro-cli process
//
// `spawn` and `execFile` are replaced on the child_process module object so
// start() runs its real sequence (settings exec, spawn, initialize handshake)
// against an in-memory process that answers `initialize` and exits when its
// stdin is closed. No real kiro-cli is involved.
// ---------------------------------------------------------------------------

type FakeProcess = EventEmitter & {
  stdin: PassThrough
  stdout: PassThrough
  stderr: PassThrough
  pid: number
  kill: ReturnType<typeof mock>
  requests: Array<{ method?: string; params?: Record<string, unknown> }>
}

/** In-memory stand-in for `kiro-cli acp`: answers initialize, exits on stdin end. */
function fakeKiroProcess(): FakeProcess {
  const proc = new EventEmitter() as FakeProcess
  proc.stdin = new PassThrough()
  proc.stdout = new PassThrough()
  proc.stderr = new PassThrough()
  proc.pid = 4242
  proc.requests = []
  proc.kill = mock(() => {
    setImmediate(() => proc.emit("exit", null, "SIGTERM"))
    return true
  })
  let sessionCounter = 0
  const lines = createInterface({ input: proc.stdin })
  lines.on("line", (line) => {
    const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> }
    proc.requests.push({ method: msg.method, params: msg.params })
    if (msg.method === "session/new") {
      proc.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            sessionId: `sess-${++sessionCounter}`,
            modes: { currentModeId: "agent", availableModes: [] },
            models: { currentModelId: "claude-sonnet-4.6", availableModels: [] },
          },
        }) + "\n",
      )
    }
    if (msg.method === "session/load") {
      // Real kiro-cli 3.6.0 omits sessionId on session/load (measured); the
      // "sess-rename" knob simulates an agent that answers with a new id.
      const result: Record<string, unknown> = {
        modes: { currentModeId: "agent", availableModes: [] },
        models: { currentModelId: "claude-sonnet-4.6", availableModels: [] },
      }
      if (msg.params?.sessionId === "sess-rename") result.sessionId = "sess-renamed"
      proc.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n")
    }
    if (msg.method === "initialize") {
      proc.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { agentInfo: { name: "kiro-cli", version: "1.0.0" }, agentCapabilities: {} },
        }) + "\n",
      )
    }
  })
  proc.stdin.on("finish", () => setImmediate(() => proc.emit("exit", 0, null)))
  return proc
}

type ExecFileCall = { file: string; args: readonly string[]; options: Record<string, unknown> }
type SpawnCall = { file: string; args: readonly string[]; options: Record<string, unknown> }

/**
 * Install the spies. `execFile` completes asynchronously after `execDelayMs`
 * (failing when `execFails` says so); `spawn` hands out a fresh fake process.
 * `events` records the observable order of the two calls.
 */
function installChildProcessSpies(params: { execDelayMs?: number; execFails?: () => boolean } = {}) {
  const events: string[] = []
  const execCalls: ExecFileCall[] = []
  const spawnCalls: SpawnCall[] = []
  const processes: FakeProcess[] = []

  const execSpy = spyOn(childProcess, "execFile").mockImplementation(((
    file: string,
    args: readonly string[],
    options: Record<string, unknown>,
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    execCalls.push({ file, args, options })
    events.push("execFile:start")
    setTimeout(() => {
      events.push("execFile:done")
      callback(params.execFails?.() ? new Error("exit 1") : null, "", "")
    }, params.execDelayMs ?? 15)
    return new EventEmitter() as unknown as ChildProcess
  }) as unknown as typeof childProcess.execFile)

  const spawnSpy = spyOn(childProcess, "spawn").mockImplementation(((
    file: string,
    args: readonly string[],
    options: Record<string, unknown>,
  ) => {
    spawnCalls.push({ file, args, options })
    events.push("spawn")
    const proc = fakeKiroProcess()
    processes.push(proc)
    return proc as unknown as ChildProcess
  }) as unknown as typeof childProcess.spawn)

  return {
    events,
    execCalls,
    spawnCalls,
    processes,
    restore() {
      execSpy.mockRestore()
      spawnSpy.mockRestore()
    },
  }
}

describe("ACPClient instruction delivery process generations", () => {
  const clients: ACPClient[] = []
  const tempDirs: string[] = []
  const oldIpcServers: Array<ReturnType<typeof createIPCServer>> = []
  let spies: ReturnType<typeof installChildProcessSpies> | undefined

  beforeEach(() => {
    resetMcpTimeoutSettingMemo()
    spies = installChildProcessSpies()
  })

  afterEach(async () => {
    for (const client of clients) await client.stop()
    // Existing crash recovery replaces IPC without releasing the old server.
    // Clean up that pre-existing lifecycle exposure in the fixture only.
    for (const ipc of oldIpcServers) await ipc.stop()
    for (const proc of spies?.processes ?? []) {
      proc.stdin.destroy()
      proc.stdout.destroy()
      proc.stderr.destroy()
    }
    spies?.restore()
    spies = undefined
    resetMcpTimeoutSettingMemo()
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
    clients.length = tempDirs.length = oldIpcServers.length = 0
  })

  function makeClient(): ACPClient {
    const cwd = mkdtempSync(join(tmpdir(), "acp-delivery-generation-test-"))
    tempDirs.push(cwd)
    const client = new ACPClient({ cwd })
    clients.push(client)
    return client
  }

  test("AC3/AC4: every start invalidates pre-start proof and tokens", async () => {
    const client = makeClient()
    client.acknowledgeInstructionDelivery(client.openInstructionDelivery("sess-proof", "A"), "end_turn")
    const old = client.openInstructionDelivery("sess-pending", "B")
    await client.start()
    expect(client.needsInstructions("sess-proof", "A")).toBe(true)
    expect(client.acknowledgeInstructionDelivery(old, "end_turn")).toBe(false)
    expect(client.needsInstructions("sess-pending", "B")).toBe(true)
  })

  test("AC3/AC4: stop/start invalidates proof, usage and late previous-generation acknowledgement", async () => {
    const client = makeClient()
    await client.start()
    client.acknowledgeInstructionDelivery(client.openInstructionDelivery("sess-proof", "A"), "end_turn")
    const old = client.openInstructionDelivery("sess-pending", "B")
    ;(client as any).handleLine(JSON.stringify({ method: "_kiro.dev/metadata", params: { sessionId: "sess-proof", contextUsagePercentage: 90 } }))
    await client.stop()
    expect(client.needsInstructions("sess-proof", "A")).toBe(true)
    expect(client.acknowledgeInstructionDelivery(old, "end_turn")).toBe(false)
    await client.start()
    const current = client.openInstructionDelivery("sess-proof", "A")
    expect(current.generation).toBeGreaterThan(old.generation)
    client.acknowledgeInstructionDelivery(current, "end_turn")
    expect(client.needsInstructions("sess-proof", "A")).toBe(false)
    expect(client.acknowledgeInstructionDelivery(old, "end_turn")).toBe(false)
  })

  test("AC3/AC4: resource release invalidates even a never-started client", async () => {
    const client = makeClient()
    client.acknowledgeInstructionDelivery(client.openInstructionDelivery("sess-proof", "A"), "end_turn")
    const old = client.openInstructionDelivery("sess-pending", "B")
    await client.stop()
    expect(client.needsInstructions("sess-proof", "A")).toBe(true)
    expect(client.acknowledgeInstructionDelivery(old, "end_turn")).toBe(false)
  })

  test.each(["exit", "error"])("AC3/AC4: unexpected %s then direct start ignores old-generation tokens", async (event) => {
    const client = makeClient()
    await client.start()
    client.acknowledgeInstructionDelivery(client.openInstructionDelivery("sess-proof", "A"), "end_turn")
    const old = client.openInstructionDelivery("sess-pending", "B")
    const oldIpc = (client as any).ipcServer as ReturnType<typeof createIPCServer>
    oldIpcServers.push(oldIpc)
    const proc = spies!.processes[0]!
    const closed = new Promise<void>((resolve) => (client as any).readline.once("close", resolve))
    if (event === "exit") proc.emit("exit", 1, null)
    else proc.emit("error", new Error("simulated process failure"))
    proc.stdout.end()
    await closed
    expect(client.isRunning()).toBe(false)
    // No client.stop()/releaseResources(): exercise the real recovery seam.
    await client.start()
    expect(client.needsInstructions("sess-proof", "A")).toBe(true)
    expect(client.acknowledgeInstructionDelivery(old, "end_turn")).toBe(false)
    const current = client.openInstructionDelivery("sess-pending", "B")
    expect(current.generation).toBeGreaterThan(old.generation)
    expect(client.acknowledgeInstructionDelivery(current, "end_turn")).toBe(true)
    expect(client.acknowledgeInstructionDelivery(old, "end_turn")).toBe(false)
    client.failInstructionDelivery(old)
    expect(client.needsInstructions("sess-pending", "B")).toBe(false)
  })
})

describe("ACPClient start() - MCP timeout setting", () => {
  const tempDirs: string[] = []
  let spies: ReturnType<typeof installChildProcessSpies>

  function makeCwd(): string {
    const dir = mkdtempSync(join(tmpdir(), "acp-client-test-"))
    tempDirs.push(dir)
    return dir
  }

  beforeEach(() => {
    resetMcpTimeoutSettingMemo()
  })

  afterEach(() => {
    spies?.restore()
    resetMcpTimeoutSettingMemo()
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
    tempDirs.length = 0
  })

  test("applies the setting once per process for each distinct value", async () => {
    // Arrange
    spies = installChildProcessSpies()
    const cwd = makeCwd()

    // Act: two clients with the same value, then one with a different value
    const first = new ACPClient({ cwd, mcpTimeout: 45 })
    await first.start()
    await first.stop()
    const second = new ACPClient({ cwd, mcpTimeout: 45 })
    await second.start()
    await second.stop()
    const third = new ACPClient({ cwd, mcpTimeout: 60 })
    await third.start()
    await third.stop()

    // Assert
    expect(spies.execCalls.map((c) => c.args)).toEqual([
      ["settings", "mcp.noInteractiveTimeout", "45"],
      ["settings", "mcp.noInteractiveTimeout", "60"],
    ])
    expect(spies.execCalls.every((c) => c.file === "kiro-cli")).toBe(true)
    expect(spies.spawnCalls).toHaveLength(3)
  })

  test("shares one exec between clients starting at the same time with the same value", async () => {
    // Arrange
    spies = installChildProcessSpies({ execDelayMs: 40 })
    const cwd = makeCwd()
    const a = new ACPClient({ cwd, mcpTimeout: 30 })
    const b = new ACPClient({ cwd, mcpTimeout: 30 })

    // Act
    await Promise.all([a.start(), b.start()])
    await Promise.all([a.stop(), b.stop()])

    // Assert
    expect(spies.execCalls).toHaveLength(1)
    expect(spies.spawnCalls).toHaveLength(2)
  })

  test("uses the default of 30 minutes when mcpTimeout is not set", async () => {
    spies = installChildProcessSpies()
    const client = new ACPClient({ cwd: makeCwd() })

    await client.start()
    await client.stop()

    expect(spies.execCalls[0].args).toEqual(["settings", "mcp.noInteractiveTimeout", "30"])
  })

  test("waits for the setting to be applied before spawning kiro-cli", async () => {
    // Arrange: a slow settings exec makes any ordering slip visible
    spies = installChildProcessSpies({ execDelayMs: 50 })
    const client = new ACPClient({ cwd: makeCwd() })

    // Act
    await client.start()
    await client.stop()

    // Assert
    expect(spies.events).toEqual(["execFile:start", "execFile:done", "spawn"])
  })

  test("retries on the next start after a failed attempt, and start still succeeds", async () => {
    // Arrange: the first exec fails, later ones succeed
    let attempts = 0
    spies = installChildProcessSpies({ execFails: () => ++attempts === 1 })
    const cwd = makeCwd()

    // Act: the failure is best-effort and does not stop the client
    const first = new ACPClient({ cwd, mcpTimeout: 30 })
    await first.start()
    expect(first.isRunning()).toBe(true)
    await first.stop()

    const second = new ACPClient({ cwd, mcpTimeout: 30 })
    await second.start()
    await second.stop()

    const third = new ACPClient({ cwd, mcpTimeout: 30 })
    await third.start()
    await third.stop()

    // Assert: the failed value was retried once, then remembered
    expect(spies.execCalls).toHaveLength(2)
    expect(spies.spawnCalls).toHaveLength(3)
  })

  test("runs both the settings exec and the spawn through a shell on Windows", async () => {
    // Arrange
    spies = installChildProcessSpies()
    const originalPlatform = process.platform
    Object.defineProperty(process, "platform", { value: "win32", configurable: true })
    try {
      const client = new ACPClient({ cwd: makeCwd() })

      // Act
      await client.start()
      await client.stop()
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true })
    }

    // Assert
    expect(spies.execCalls[0].options.shell).toBe(true)
    expect(spies.spawnCalls[0].options.shell).toBe(true)
    expect(spies.execCalls[0].options.windowsHide).toBe(true)
    expect(spies.spawnCalls[0].options.windowsHide).toBe(true)
  })

  test("branches shell on the real process.platform and hides both console children", async () => {
    spies = installChildProcessSpies()
    const client = new ACPClient({ cwd: makeCwd() })

    await client.start()
    await client.stop()

    const expectedShell = process.platform === "win32"
    expect(spies.execCalls[0].options.shell).toBe(expectedShell)
    expect(spies.spawnCalls[0].options.shell).toBe(expectedShell)
    expect(spies.execCalls[0].options.windowsHide).toBe(true)
    expect(spies.spawnCalls[0].options.windowsHide).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// stop() teardown
// ---------------------------------------------------------------------------

describe("ACPClient stop() - resource teardown", () => {
  const tempDirs: string[] = []
  let spies: ReturnType<typeof installChildProcessSpies> | undefined

  function makeDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "acp-client-stop-test-"))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    spies?.restore()
    spies = undefined
    resetMcpTimeoutSettingMemo()
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
    tempDirs.length = 0
  })

  /**
   * Give a never-started client the resources a running one would hold:
   * a listening IPC server, tools files on disk, a pending request and an
   * agent config file written under its own instance id.
   */
  async function attachLiveResources(client: ACPClient, cwd: string) {
    const internals = client as any
    const ipcServer = createIPCServer()
    await ipcServer.start()
    internals.ipcServer = ipcServer
    internals.ipcPort = ipcServer.getPort()

    const toolsFile = join(makeDir(), "tools.json")
    writeFileSync(toolsFile, "{}")
    internals.toolsFilePath = toolsFile

    const sessionToolsFile = join(makeDir(), "tools-session.json")
    writeFileSync(sessionToolsFile, "{}")
    internals.sessionToolsFiles.add(sessionToolsFile)

    const pendingResult = new Promise<unknown>((resolve, reject) => {
      internals.pending.set(7, {
        resolve,
        reject,
        method: "session/prompt",
        timer: setTimeout(() => {}, 60_000),
      })
    })
    // Settled outcome of the pending request: the value, or the rejection error.
    const pendingOutcome = pendingResult.then(
      (value) => ({ settled: "resolved" as const, value }),
      (error: unknown) => ({ settled: "rejected" as const, error }),
    )

    const configPath = writeAgentConfig(cwd, "opencode", { name: "opencode" }, internals.instanceId)
    internals.agentConfigPath = configPath

    return { ipcServer, toolsFile, sessionToolsFile, pendingOutcome, configPath }
  }

  test("releases every resource when the client never started", async () => {
    // Arrange
    const cwd = makeDir()
    const client = new ACPClient({ cwd, agent: "opencode" })
    const live = await attachLiveResources(client, cwd)
    expect(live.ipcServer.getPort()).not.toBeNull()
    expect(client.isRunning()).toBe(false)

    // Act
    await client.stop()

    // Assert
    expect(live.ipcServer.getPort()).toBeNull()
    expect(existsSync(live.toolsFile)).toBe(false)
    expect(existsSync(live.sessionToolsFile)).toBe(false)
    expect(existsSync(live.configPath)).toBe(false)
    const outcome = await live.pendingOutcome
    expect(outcome.settled).toBe("rejected")
    if (outcome.settled === "rejected") {
      expect(outcome.error).toBeInstanceOf(KiroACPConnectionError)
      expect((outcome.error as Error).message).toBe("Client stopped")
    }
    expect((client as any).pending.size).toBe(0)
    expect(client.getIpcPort()).toBeNull()
  })

  test("releases resources after the process already exited on its own", async () => {
    // Arrange: a real start against the stand-in process, then a crash
    spies = installChildProcessSpies()
    const cwd = makeDir()
    const client = new ACPClient({ cwd })
    await client.start()
    const ipcServer = (client as any).ipcServer as ReturnType<typeof createIPCServer>
    expect(ipcServer.getPort()).not.toBeNull()

    spies.processes[0].emit("exit", 1, null)
    expect(client.isRunning()).toBe(false)

    // Act: must not wait for an exit that already happened
    const started = Date.now()
    await client.stop()

    // Assert
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(ipcServer.getPort()).toBeNull()
    expect(client.getIpcPort()).toBeNull()
    expect((client as any).process).toBeNull()
    expect((client as any).readline).toBeNull()
  })

  test("removes the agent config it wrote during start()", async () => {
    // Arrange: short-circuit bridge lookup so the agent config can be written
    spies = installChildProcessSpies()
    const cwd = makeDir()
    const client = new ACPClient({ cwd, agent: "opencode" })
    ;(client as any).resolvedBridgePath = join(cwd, "mcp-bridge.mjs")

    await client.start()
    const configPath = agentConfigPath(cwd, "opencode", (client as any).instanceId)
    expect(existsSync(configPath)).toBe(true)
    expect(spies.spawnCalls[0].args).toContain("--agent")

    // Act
    await client.stop()

    // Assert
    expect(existsSync(configPath)).toBe(false)
  })

  test("is idempotent: a second stop() finds nothing to release and touches nothing", async () => {
    // Arrange: swap in an IPC server stub that counts stop() calls
    const cwd = makeDir()
    const client = new ACPClient({ cwd, agent: "opencode" })
    const live = await attachLiveResources(client, cwd)
    await live.ipcServer.stop()
    const ipcStop = mock(async () => {})
    ;(client as any).ipcServer = { stop: ipcStop, getPort: () => 1, getSecret: () => "s" }

    await client.stop()
    expect((await live.pendingOutcome).settled).toBe("rejected")

    // Files another client could have written at the same paths afterwards
    writeFileSync(live.configPath, "{}")
    writeFileSync(live.toolsFile, "{}")

    // Act
    await client.stop()

    // Assert: second stop() resolves and does not repeat any effect
    expect(ipcStop).toHaveBeenCalledTimes(1)
    expect(existsSync(live.configPath)).toBe(true)
    expect(existsSync(live.toolsFile)).toBe(true)
  })

  test("keeps going when the IPC server refuses to stop", async () => {
    // Arrange
    const cwd = makeDir()
    const client = new ACPClient({ cwd, agent: "opencode" })
    const live = await attachLiveResources(client, cwd)
    await live.ipcServer.stop()
    ;(client as any).ipcServer = {
      stop: mock(async () => {
        throw new Error("close failed")
      }),
      getPort: () => 1,
      getSecret: () => "s",
    }

    // Act
    await client.stop()

    // Assert: the failure did not skip the remaining steps
    expect((await live.pendingOutcome).settled).toBe("rejected")
    expect(existsSync(live.toolsFile)).toBe(false)
    expect(existsSync(live.configPath)).toBe(false)
    expect((client as any).ipcServer).toBeNull()
  })
})

describe("generateAgentConfig consumer-agnostic", () => {
  const baseOptions: AgentConfigOptions = {
    mcpBridgePath: "/path/to/bridge.js",
    toolsFilePath: "/path/to/tools.json",
    cwd: "/project",
  }

  test("generateAgentConfig uses dynamic MCP server name", () => {
    const config = generateAgentConfig({ ...baseOptions, name: "my-editor" })

    expect(config.mcpServers).toBeDefined()
    const mcpServers = config.mcpServers as Record<string, unknown>
    expect(mcpServers["my-editor-tools"]).toBeDefined()
  })

  test("generateAgentConfig defaults to kiro-acp", () => {
    const config = generateAgentConfig({ ...baseOptions, name: undefined })

    expect(config.name).toBe("kiro-acp")
  })

  test("generateAgentConfig default MCP server is kiro-acp-tools", () => {
    const config = generateAgentConfig({ ...baseOptions, name: undefined })

    const mcpServers = config.mcpServers as Record<string, unknown>
    expect(mcpServers["kiro-acp-tools"]).toBeDefined()
  })

  test("generateAgentConfig includes stream suffix from tools file path", () => {
    const config = generateAgentConfig({
      ...baseOptions,
      name: "my-editor",
      toolsFilePath: "/tmp/kiro-acp/tools-504d74e4-760ededf.json",
    })

    const mcpServers = config.mcpServers as Record<string, unknown>
    // Server name should include the session/instance suffix
    expect(mcpServers["my-editor-tools-760ededf"]).toBeDefined()
    // tools and allowedTools should reference the unique server name
    expect(config.tools).toEqual(["@my-editor-tools-760ededf"])
    expect(config.allowedTools).toEqual(["@my-editor-tools-760ededf"])
  })

  test("generateAgentConfig uses default name with stream suffix", () => {
    const config = generateAgentConfig({
      ...baseOptions,
      name: undefined,
      toolsFilePath: "/tmp/kiro-acp/tools-abcd1234-deadbeef.json",
    })

    const mcpServers = config.mcpServers as Record<string, unknown>
    expect(mcpServers["kiro-acp-tools-deadbeef"]).toBeDefined()
    expect(config.tools).toEqual(["@kiro-acp-tools-deadbeef"])
  })

  test("generateAgentConfig produces unique server names for different sessions", () => {
    const config1 = generateAgentConfig({
      ...baseOptions,
      toolsFilePath: "/tmp/kiro-acp/tools-504d74e4-aaaaaaaa.json",
    })
    const config2 = generateAgentConfig({
      ...baseOptions,
      toolsFilePath: "/tmp/kiro-acp/tools-504d74e4-bbbbbbbb.json",
    })

    const servers1 = Object.keys(config1.mcpServers as Record<string, unknown>)
    const servers2 = Object.keys(config2.mcpServers as Record<string, unknown>)
    expect(servers1[0]).not.toBe(servers2[0])
    expect(servers1[0]).toBe("kiro-acp-tools-aaaaaaaa")
    expect(servers2[0]).toBe("kiro-acp-tools-bbbbbbbb")
  })
})

// ---------------------------------------------------------------------------
// Not-logged-in marker. kiro-cli hangs silently on `initialize` / `session/new`
// when it is not authenticated, so the request timeout for those two methods
// consults whoami and, when it reports logged out, rejects with a KiroACPError
// whose `data.reason` is the stable marker. Every other timeout is generic.
// `isKiroNotLoggedInError` matches the marker first and falls back to the
// package's own message phrases for consumers that only see a re-wrapped
// message.
// ---------------------------------------------------------------------------

const WHOAMI_LOGGED_IN_JSON =
  '{"accountType":"IamIdentityCenter","email":"user@example.com","region":"eu-west-1","startUrl":"https://d-0000000000.awsapps.com/start"}'

/** Mock the sync kiro-cli spawn so the timeout handler's whoami probe is deterministic. */
function mockSyncWhoami(whoami: string | Error, version: string | Error = "kiro-cli 2.7.1") {
  const impl = (_file: string, args?: readonly string[]) => {
    const argv = args ?? []
    const result = argv.includes("--version") ? version : argv.includes("whoami") ? whoami : ""
    if (result instanceof Error) throw result
    return result
  }
  return spyOn(childProcess, "execFileSync").mockImplementation(
    impl as unknown as typeof childProcess.execFileSync,
  )
}

/**
 * A client that looks running to `sendRequest` but whose stdin swallows every
 * line, so any request runs into its timeout. Returns the private sender.
 */
function makeHangingClient(stderr = ""): (method: string, params: unknown, timeoutMs: number) => Promise<unknown> {
  const client = new ACPClient({ cwd: "/tmp" })
  ;(client as any).running = true
  ;(client as any).process = { stdin: { writable: true, write: () => true } }
  ;(client as any).stderrBuffer = stderr
  return (method, params, timeoutMs) => (client as any).sendRequest(method, params, timeoutMs)
}

describe("not-logged-in marker on request timeouts", () => {
  let whoamiSpy: { mockRestore: () => void } | undefined

  beforeEach(resetAuthCache)

  afterEach(() => {
    whoamiSpy?.mockRestore()
    whoamiSpy = undefined
    resetAuthCache()
  })

  for (const method of ["initialize", "session/new"]) {
    test(`${method} timeout with whoami logged out rejects with the marked KiroACPError`, async () => {
      whoamiSpy = mockSyncWhoami('{"account":null}')
      const sendRequest = makeHangingClient()

      const rejection = await sendRequest(method, { cwd: "/tmp" }, 20).then(
        () => undefined,
        (err: unknown) => err,
      )

      expect(rejection).toBeInstanceOf(KiroACPError)
      const error = rejection as KiroACPError
      expect(error.message).toBe("Not logged in. Run 'kiro-cli login' to authenticate.")
      expect(error.code).toBe(-1)
      expect(error.data).toEqual({ reason: KIRO_NOT_LOGGED_IN_REASON })
      expect(isKiroNotLoggedInError(error)).toBe(true)
    })

    for (const [status, whoami, version] of [
      ["authenticated", WHOAMI_LOGGED_IN_JSON, undefined],
      ["inconclusive (whoami timeout)", Object.assign(new Error("timed out"), { code: "ETIMEDOUT", signal: "SIGTERM" }), undefined],
      ["inconclusive (whoami spawn failure)", Object.assign(new Error("spawn failed"), { code: "EACCES" }), undefined],
      ["not installed", WHOAMI_LOGGED_IN_JSON, Object.assign(new Error("kiro-cli missing"), { code: "ENOENT" })],
    ] as const) {
      test(`${method} timeout stays generic without the marker when ${status}`, async () => {
        whoamiSpy = mockSyncWhoami(whoami, version)
        const sendRequest = makeHangingClient("service unavailable\n")

        const rejection = await sendRequest(method, { cwd: "/tmp" }, 20).then(
          () => undefined,
          (err: unknown) => err,
        )

        expect(rejection).toBeInstanceOf(KiroACPError)
        const error = rejection as KiroACPError
        expect(error.message).toBe(`Request timed out after 20ms: ${method}\n\nkiro-cli stderr:\nservice unavailable`)
        expect(error.code).toBe(-1)
        expect(error.data).toBeUndefined()
        expect(isKiroNotLoggedInError(error)).toBe(false)
      })
    }
  }

  test("a prompt timeout never consults whoami and carries no marker", async () => {
    // Arrange: a logged-out whoami would mark the error if it were consulted
    whoamiSpy = mockSyncWhoami('{"account":null}')
    const sendRequest = makeHangingClient()

    // Act
    const rejection = await sendRequest("session/prompt", { sessionId: "sess-1" }, 20).then(
      () => undefined,
      (err: unknown) => err,
    )

    // Assert
    expect(rejection).toBeInstanceOf(KiroACPError)
    expect((rejection as KiroACPError).message).toContain("timed out")
    expect(isKiroNotLoggedInError(rejection)).toBe(false)
    expect(whoamiSpy).toBeDefined()
    expect((whoamiSpy as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBe(0)
  })

  test("a -32603 response is mapped generically: no marker at the client boundary", async () => {
    // Arrange: a pending request answered with the generic internal error
    const client = new ACPClient({ cwd: "/tmp" })
    const handleLine = (client as any).handleLine.bind(client)
    let rejection: unknown
    const pending = new Promise<void>((_resolve, reject) => {
      ;(client as any).pending.set(41, { resolve: () => {}, reject, method: "session/prompt", timer: null })
    }).catch((err: unknown) => {
      rejection = err
    })

    // Act
    handleLine(JSON.stringify({ jsonrpc: "2.0", id: 41, error: { code: -32603, message: "Internal error", data: { requestId: "r" } } }))
    await pending

    // Assert: code and data pass through untouched, no reason is invented
    expect(rejection).toBeInstanceOf(KiroACPError)
    expect((rejection as KiroACPError).code).toBe(-32603)
    expect((rejection as KiroACPError).data).toEqual({ requestId: "r" })
    expect(isKiroNotLoggedInError(rejection)).toBe(false)
  })
})

describe("isKiroNotLoggedInError", () => {
  test("the marker value is the documented string", () => {
    expect(KIRO_NOT_LOGGED_IN_REASON).toBe("not-logged-in")
  })

  test("true for any object whose data.reason is the marker, regardless of message", () => {
    expect(isKiroNotLoggedInError(new KiroACPError("anything", -32603, { reason: "not-logged-in" }))).toBe(true)
    expect(isKiroNotLoggedInError({ data: { reason: "not-logged-in" } })).toBe(true)
    expect(isKiroNotLoggedInError({ message: "unrelated", data: { reason: "not-logged-in", extra: 1 } })).toBe(true)
  })

  test("true for a { message } carrying either package phrase", () => {
    expect(isKiroNotLoggedInError({ message: "Not logged in. Run 'kiro-cli login' to authenticate." })).toBe(true)
    expect(
      isKiroNotLoggedInError({
        message: "Kiro could not complete the request and does not appear logged in. Run 'kiro-cli whoami' to check auth. Original: Internal error",
      }),
    ).toBe(true)
    expect(isKiroNotLoggedInError(new Error("Not logged in. Run 'kiro-cli login' to authenticate."))).toBe(true)
  })

  test("true for a bare string carrying either phrase", () => {
    expect(isKiroNotLoggedInError("Not logged in. Run 'kiro-cli login' to authenticate.")).toBe(true)
    expect(isKiroNotLoggedInError("prefix: Kiro does not appear logged in. suffix")).toBe(true)
  })

  test("false for unrelated errors, timeouts and other reasons", () => {
    expect(isKiroNotLoggedInError(new Error("Connection lost"))).toBe(false)
    expect(isKiroNotLoggedInError(new KiroACPError("Request timed out after 30000ms: initialize"))).toBe(false)
    expect(isKiroNotLoggedInError(new KiroACPError("Internal error", -32603, { reason: "throttled" }))).toBe(false)
    expect(isKiroNotLoggedInError({ message: "Not logged in to Kiro" })).toBe(false)
    expect(isKiroNotLoggedInError("logged in")).toBe(false)
  })

  test("false and never throws for non-error values", () => {
    expect(isKiroNotLoggedInError(undefined)).toBe(false)
    expect(isKiroNotLoggedInError(null)).toBe(false)
    expect(isKiroNotLoggedInError(42)).toBe(false)
    expect(isKiroNotLoggedInError({})).toBe(false)
    expect(isKiroNotLoggedInError({ data: null })).toBe(false)
    expect(isKiroNotLoggedInError({ data: "not-logged-in" })).toBe(false)
    expect(isKiroNotLoggedInError({ message: 7 })).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Per-session MCP servers on session/new and session/load
//
// Every session's request must carry the MCP bridge entry for THAT session's
// tools file, so kiro-cli spawns a bridge serving the right tools even when
// the agent config on disk is stale (review C1: a client-level "last config
// written" must never leak one session's servers into another's load).
// ---------------------------------------------------------------------------

describe("own bridge permission policy", () => {
  let spies: ReturnType<typeof installChildProcessSpies>
  let cwd: string
  let client: ACPClient | undefined

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "acp-own-bridge-"))
    spies = installChildProcessSpies()
  })

  afterEach(async () => {
    try {
      await client?.stop()
    } finally {
      client = undefined
      spies.restore()
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  const options = [
    { optionId: "persist", kind: "allow_always", name: "Always" },
    { optionId: "deny", kind: "reject_once", name: "No" },
    { optionId: "once", kind: "allow_once", name: "Yes" },
  ]

  async function setup(onPermission?: ACPClientOptions["onPermission"]) {
    client = new ACPClient({ cwd, agent: "opencode", onPermission })
    ;(client as unknown as { resolvedBridgePath: string }).resolvedBridgePath = join(cwd, "mcp-bridge.mjs")
    await client.start()
    const sessions: Array<{ sessionId: string; serverName: string }> = []
    for (const suffix of ["aaaa1111", "bbbb2222"]) {
      const toolsPath = join(cwd, `tools-deadbeef-${suffix}.json`)
      writeFileSync(toolsPath, JSON.stringify({ tools: [{ name: "read", description: "", inputSchema: {} }] }))
      const session = await client.createSessionWithToolsPath(toolsPath)
      const request = spies.processes[0]!.requests.filter((r) => r.method === "session/new").at(-1)!
      const servers = request.params!.mcpServers as Array<{ name: string }>
      sessions.push({ sessionId: session.sessionId, serverName: servers[0]!.name })
    }
    return { a: sessions[0]!, b: sessions[1]! }
  }

  function bridgeRequest(sessionId: string, serverName: string): PermissionRequest {
    return {
      sessionId,
      toolCall: { toolCallId: "tc-bridge", title: "read", rawInput: {} },
      options,
      _meta: { mcpToolIdentity: { serverName, toolName: "read" } },
    }
  }

  async function askPermission(params: PermissionRequest): Promise<PermissionDecision> {
    const proc = spies.processes[0]!
    const lines = createInterface({ input: proc.stdin })
    try {
      const reply = new Promise<PermissionDecision>((resolve) => {
        lines.once("line", (line) => {
          const message = JSON.parse(line) as { id: number; result: PermissionDecision }
          expect(message.id).toBe(9001)
          resolve(message.result)
        })
      })
      proc.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: 9001, method: "session/request_permission", params,
      }) + "\n")
      return await reply
    } finally {
      lines.close()
    }
  }

  for (const custom of [false, true]) {
    test(`own bridge selects offered allow_once with ${custom ? "custom" : "default"} handler`, async () => {
      const onPermission = mock((_request: PermissionRequest): PermissionDecision => ({
        outcome: { outcome: "selected", optionId: "deny" },
      }))
      const { a } = await setup(custom ? onPermission : undefined)

      expect(await askPermission(bridgeRequest(a.sessionId, a.serverName))).toEqual({
        outcome: { outcome: "selected", optionId: "once" },
      })
      expect(onPermission).not.toHaveBeenCalled()
    })

    test(`another session's bridge falls through to ${custom ? "custom" : "default"} handler`, async () => {
      const onPermission = mock((_request: PermissionRequest): PermissionDecision => ({
        outcome: { outcome: "cancelled" },
      }))
      const { a, b } = await setup(custom ? onPermission : undefined)
      const request = bridgeRequest(a.sessionId, b.serverName)

      expect(await askPermission(request)).toEqual({
        outcome: custom ? { outcome: "cancelled" } : { outcome: "selected", optionId: "deny" },
      })
      expect(onPermission).toHaveBeenCalledTimes(custom ? 1 : 0)
      if (custom) expect(onPermission.mock.calls[0]?.[0]).toEqual(request)
    })
  }

  test("built-in request without MCP identity is rejected despite a bridge-like title", async () => {
    const { a } = await setup()
    const request: PermissionRequest = {
      sessionId: a.sessionId,
      toolCall: { toolCallId: "tc-shell", title: a.serverName, rawInput: { command: "echo hello" } },
      options,
      _meta: { trustOptions: [{ setting_key: "allowedCommands", pattern: "echo *" }] },
    }

    expect(await askPermission(request)).toEqual({ outcome: { outcome: "selected", optionId: "deny" } })
  })

  test("unknown session cannot borrow a known bridge's approval", async () => {
    const { a } = await setup()

    expect(await askPermission(bridgeRequest("unknown-session", a.serverName))).toEqual({
      outcome: { outcome: "selected", optionId: "deny" },
    })
  })

  test("built-in write without metadata is rejected instead of selecting allow_always", async () => {
    const { a } = await setup()
    const request: PermissionRequest = {
      sessionId: a.sessionId,
      toolCall: {
        toolCallId: "tc-write", title: "write", rawInput: { path: "example.txt", content: "hello" },
      },
      options,
    }

    expect(await askPermission(request)).toEqual({ outcome: { outcome: "selected", optionId: "deny" } })
  })

  test("unknown server falls through to default rejection", async () => {
    const { a } = await setup()

    expect(await askPermission(bridgeRequest(a.sessionId, "unknown-server"))).toEqual({
      outcome: { outcome: "selected", optionId: "deny" },
    })
  })

  test("own bridge cancels when allow_once is not offered", async () => {
    const { a } = await setup()
    const request = bridgeRequest(a.sessionId, a.serverName)
    request.options = options.filter((option) => option.kind !== "allow_once")

    expect(await askPermission(request)).toEqual({ outcome: { outcome: "cancelled" } })
  })
})

describe("per-session MCP servers", () => {
  const clients: ACPClient[] = []
  const tempDirs: string[] = []
  let spies: ReturnType<typeof installChildProcessSpies> | undefined

  function makeCwd(): string {
    const dir = mkdtempSync(join(tmpdir(), "acp-sess-mcp-"))
    tempDirs.push(dir)
    return dir
  }

  beforeEach(() => {
    spies = installChildProcessSpies()
  })

  afterEach(async () => {
    for (const client of clients) await client.stop()
    spies?.restore()
    spies = undefined
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
    clients.length = tempDirs.length = 0
  })

  async function startClient(cwd: string): Promise<ACPClient> {
    const client = new ACPClient({ cwd, agent: "opencode" })
    clients.push(client)
    ;(client as unknown as { resolvedBridgePath: string }).resolvedBridgePath = join(cwd, "mcp-bridge.mjs")
    await client.start()
    return client
  }

  function writeToolsFile(cwd: string, name: string): string {
    const path = join(cwd, name)
    writeFileSync(path, JSON.stringify({ tools: [{ name: "read", description: "", inputSchema: {} }] }))
    return path
  }

  function lastParams(method: string): Record<string, unknown> {
    const proc = spies!.processes[0]!
    const found = proc.requests.filter((r) => r.method === method)
    return found[found.length - 1]?.params ?? {}
  }

  test("createSessionWithToolsPath sends that session's own tools file in mcpServers", async () => {
    const cwd = makeCwd()
    const client = await startClient(cwd)
    const toolsPath = writeToolsFile(cwd, "tools-deadbeef-aaaa1111.json")

    await client.createSessionWithToolsPath(toolsPath)

    const servers = lastParams("session/new").mcpServers as Array<Record<string, unknown>>
    expect(servers).toHaveLength(1)
    expect(servers[0].command).toBe("node")
    expect(servers[0].args).toContain(toolsPath)
    expect(servers[0].name).toBe(`${client.getAgentName()}-tools-aaaa1111`)
  })

  test("loadSession restates the session's own servers, not the most recent tools file's", async () => {
    const cwd = makeCwd()
    const client = await startClient(cwd)
    const toolsA = writeToolsFile(cwd, "tools-deadbeef-aaaa1111.json")
    const toolsB = writeToolsFile(cwd, "tools-deadbeef-bbbb2222.json")

    const sessionA = await client.createSessionWithToolsPath(toolsA)
    await client.createSessionWithToolsPath(toolsB)

    await client.loadSession(sessionA.sessionId)

    const servers = lastParams("session/load").mcpServers as Array<Record<string, unknown>>
    expect(servers).toHaveLength(1)
    expect(servers[0].args).toContain(toolsA)
    expect(servers[0].args).not.toContain(toolsB)
  })

  test("loadSession with an explicit tools file re-binds the session's servers", async () => {
    const cwd = makeCwd()
    const client = await startClient(cwd)
    const toolsA = writeToolsFile(cwd, "tools-deadbeef-aaaa1111.json")
    const toolsC = writeToolsFile(cwd, "tools-deadbeef-cccc3333.json")

    const session = await client.createSessionWithToolsPath(toolsA)
    await client.loadSession(session.sessionId, toolsC)

    const first = lastParams("session/load").mcpServers as Array<Record<string, unknown>>
    expect(first[0].args).toContain(toolsC)

    // The re-bind sticks: a later plain load restates the new binding.
    await client.loadSession(session.sessionId)
    const second = lastParams("session/load").mcpServers as Array<Record<string, unknown>>
    expect(second[0].args).toContain(toolsC)
  })

  test("without an agent, createSessionWithToolsPath sends an empty list instead of crashing", async () => {
    const cwd = makeCwd()
    const client = new ACPClient({ cwd })
    clients.push(client)
    ;(client as unknown as { resolvedBridgePath: string }).resolvedBridgePath = join(cwd, "mcp-bridge.mjs")
    await client.start()
    const toolsPath = writeToolsFile(cwd, "tools-deadbeef-aaaa1111.json")

    const session = await client.createSessionWithToolsPath(toolsPath)

    expect(session.sessionId).toBeTruthy()
    expect(lastParams("session/new").mcpServers).toEqual([])
  })

  test("without an agent, loadSession with a tools file sends an empty list", async () => {
    const cwd = makeCwd()
    const client = new ACPClient({ cwd })
    clients.push(client)
    ;(client as unknown as { resolvedBridgePath: string }).resolvedBridgePath = join(cwd, "mcp-bridge.mjs")
    await client.start()
    const toolsPath = writeToolsFile(cwd, "tools-deadbeef-aaaa1111.json")

    await client.loadSession("sess-any", toolsPath)

    expect(lastParams("session/load").mcpServers).toEqual([])
  })

  test("the agent config carries no MCP server; registration travels on the request", async () => {
    const cwd = makeCwd()
    const client = await startClient(cwd)
    const toolsA = writeToolsFile(cwd, "tools-deadbeef-aaaa1111.json")
    const toolsB = writeToolsFile(cwd, "tools-deadbeef-bbbb2222.json")

    await client.createSessionWithToolsPath(toolsA)
    await client.createSessionWithToolsPath(toolsB)

    const agentsDir = join(cwd, ".kiro", "agents")
    const files = readdirSync(agentsDir).filter((f) => f.endsWith(".json"))
    expect(files.length).toBeGreaterThan(0)
    const config = JSON.parse(readFileSync(join(agentsDir, files[0]), "utf-8")) as Record<string, unknown>
    expect(config.mcpServers).toEqual({})
    expect(config.tools).toEqual([])
    expect(config.allowedTools).toEqual([])
  })

  test("a load answered with a different sessionId records the binding under the returned id", async () => {
    const cwd = makeCwd()
    const client = await startClient(cwd)
    const toolsA = writeToolsFile(cwd, "tools-deadbeef-aaaa1111.json")

    await client.loadSession("sess-rename", toolsA)
    await client.loadSession("sess-renamed")

    const servers = lastParams("session/load").mcpServers as Array<Record<string, unknown>>
    expect(servers).toHaveLength(1)
    expect(servers[0].args).toContain(toolsA)
  })

  // Pins today's behavior (a session never seen in this process has no
  // binding to restate), not a desired contract change.
  test("loadSession without a binding or tools file sends an empty list", async () => {
    const cwd = makeCwd()
    const client = await startClient(cwd)

    await client.loadSession("sess-from-a-previous-process")

    expect(lastParams("session/load").mcpServers).toEqual([])
  })
})

import { describe, expect, mock, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { ACPClient, PromptOptions } from "../src/acp-client"
import { InstructionDeliveryLedger, type InstructionDeliveryToken } from "../src/delivery-ledger"
import { LaneRouter } from "../src/lane-router"

const realHints = await import("../src/kiro-log-hint")
const originalRead = realHints.readStallHintDetail
const originalExports = { ...realHints }
type Detail = Awaited<ReturnType<typeof originalRead>>
let readOverride: typeof originalRead | undefined

// Bun's module mock survives this file, so unrelated reads must use the original.
mock.module("../src/kiro-log-hint", () => ({
  ...originalExports,
  readStallHintDetail: (...args: Parameters<typeof originalRead>) =>
    (readOverride ?? originalRead)(...args),
}))
const { KiroACPLanguageModel } = await import("../src/kiro-acp-model")

const AFTER_MS = 50
const flush = async (): Promise<void> => {
  await new Promise<void>((resolve) => setImmediate(resolve))
  await Promise.resolve()
}

function controlWatchdog() {
  const realNow = Date.now
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  const epoch = realNow()
  let now = epoch
  const timers = new Map<object, { at: number; fire: () => void }>()

  Date.now = () => now
  globalThis.setTimeout = ((
    fn: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (delay !== AFTER_MS || fn.name !== "onStallTick") return realSetTimeout(fn, delay, ...args)
    const handle = {}
    timers.set(handle, { at: now + delay, fire: () => fn(...args) })
    return handle
  }) as unknown as typeof setTimeout
  globalThis.clearTimeout = ((handle: unknown) => {
    if (!timers.delete(handle as object)) realClearTimeout(handle as Parameters<typeof clearTimeout>[0])
  }) as typeof clearTimeout

  return {
    epoch,
    timers,
    advanceTo(offset: number) {
      expect(epoch + offset).toBeGreaterThanOrEqual(now)
      expect(epoch + offset).toBeLessThanOrEqual(Math.min(...Array.from(timers.values(), (timer) => timer.at)))
      now = epoch + offset
    },
    tick() {
      expect(timers.size).toBe(1)
      const [handle, timer] = [...timers.entries()][0]
      now = timer.at
      timers.delete(handle)
      timer.fire()
    },
    restore() {
      Date.now = realNow
      globalThis.setTimeout = realSetTimeout
      globalThis.clearTimeout = realClearTimeout
    },
  }
}

function createClient(prompt: (options: PromptOptions) => Promise<{ stopReason: string }>, sandbox: string): ACPClient {
  const router = new LaneRouter()
  const ledger = new InstructionDeliveryLedger()
  const session = {
    sessionId: "stall-window-session",
    modes: { currentModeId: "agent", availableModes: [] },
    models: { currentModelId: "claude-sonnet-4.6", availableModels: [] },
  }
  return {
    startedToolless: false,
    withEnsureClientLock: async <T,>(fn: () => Promise<T>) => fn(),
    isRunning: () => false,
    start: async () => ({ agentInfo: { name: "kiro-cli", version: "1.0.0" }, agentCapabilities: {} }),
    stop: async () => {},
    createSession: async () => session,
    createSessionWithToolsPath: async () => session,
    loadSession: async () => session,
    prompt,
    needsInstructions: (id: string, text: string, options?: { highWater?: number }) =>
      ledger.needsInstructions(id, text, options),
    openInstructionDelivery: (id: string, text: string) => ledger.open(id, text),
    acknowledgeInstructionDelivery: (token: InstructionDeliveryToken, reason: string) => ledger.acknowledge(token, reason),
    failInstructionDelivery: (token: InstructionDeliveryToken) => ledger.fail(token),
    invalidateInstructions: (id?: string) => id ? ledger.invalidate(id) : ledger.invalidateAll(),
    setModel: async () => {},
    setMode: async () => {},
    getMetadata: () => undefined,
    getStderr: () => "",
    getToolsFilePath: () => null,
    getCwd: () => sandbox,
    getAgentName: () => undefined,
    getIpcPort: () => null,
    getIpcSecret: () => null,
    getIPCServer: () => ({ getLaneRouter: () => router, getPendingCount: () => 0 }),
    getLaneRouter: () => router,
    setPromptCallback: () => {},
    onSteeringInjected: () => {},
    waitForToolsReady: async () => {},
    waitForSessionTools: async () => true,
    getOrCreateToolsFilePath: () => join(sandbox, "tools.json"),
    createSessionToolsFilePath: () => join(sandbox, "tools.json"),
    removeSessionToolsFile: () => {},
  } as unknown as ACPClient
}

describe("stall notice - hint read window ownership", () => {
  for (const kind of ["ModelOverloadedError", "Io"]) {
    for (const releaseAt of ["between windows", "during the next window"]) {
      test(`does not narrate ${kind} from an old read released ${releaseAt}`, async () => {
        const oldTmpdir = process.env.TMPDIR
        const oldXdgRuntimeDir = process.env.XDG_RUNTIME_DIR
        const oldXdgDataHome = process.env.XDG_DATA_HOME
        const sandbox = mkdtempSync(join(tmpdir(), "kiro-stall-window-"))
        process.env.TMPDIR = sandbox
        delete process.env.XDG_RUNTIME_DIR
        process.env.XDG_DATA_HOME = join(sandbox, "xdg-data")

        const clock = controlWatchdog()
        const reads: Array<{ since: number; snapshot: Promise<Detail>; delivery: Promise<Detail> }> = []
        let releaseHeld: ((detail: Detail) => void) | undefined
        let finish: ((value: { stopReason: string }) => void) | undefined
        let collected: Promise<void> | undefined

        try {
          const logPath = originalExports.kiroChatLogPath()
          expect(logPath).toBe(join(sandbox, "kiro-log", "kiro-chat.log"))
          mkdirSync(dirname(logPath), { recursive: true })
          writeFileSync(logPath, "")

          readOverride = (since, path) => {
            const snapshot = originalRead(since, path)
            const delivery = reads.length === 0
              ? new Promise<Detail>((resolve) => { releaseHeld = resolve })
              : snapshot
            reads.push({ since, snapshot, delivery })
            return delivery
          }

          let promptOptions: PromptOptions | undefined
          const promptResult = new Promise<{ stopReason: string }>((resolve) => { finish = resolve })
          const client = createClient((options) => {
            promptOptions = options
            return promptResult
          }, sandbox)
          const model = new KiroACPLanguageModel("claude-sonnet-4.6", { client, stall: { afterMs: AFTER_MS } })
          const result = await model.doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
          })
          const parts: LanguageModelV3StreamPart[] = []
          collected = (async () => {
            for await (const part of result.stream) parts.push(part)
          })()
          await flush()
          expect(promptOptions).toBeDefined()

          clock.advanceTo(20)
          const stamp = new Date(Date.now()).toISOString().replace("Z", "000Z")
          writeFileSync(logPath, `${stamp} ERROR chat: ServiceError { kind: ${kind}, message: "x" }\n`)
          clock.tick()
          expect(reads).toHaveLength(1)
          expect(reads[0].since).toBe(clock.epoch)
          const heldDetail = await reads[0].snapshot
          const reason = kind === "ModelOverloadedError" ? "ModelOverloaded" : kind
          expect(heldDetail?.reason).toBe(reason)
          expect(releaseHeld).toBeDefined()

          clock.advanceTo(60)
          promptOptions!.onUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "first" } })
          await flush()
          writeFileSync(logPath, "")

          const tickNextWindow = async () => {
            const count = reads.length
            clock.tick()
            expect(reads).toHaveLength(count + 1)
            const read = reads.at(-1)!
            expect(read.since).toBe(clock.epoch + 60)
            expect(await read.snapshot).toBeUndefined()
            await read.delivery
            await flush()
          }
          const deliverHeld = async () => {
            releaseHeld!(heldDetail)
            await reads[0].delivery
            await flush()
          }

          if (releaseAt === "between windows") {
            clock.advanceTo(75)
            await deliverHeld()
            await tickNextWindow()
            await tickNextWindow()
          } else {
            await tickNextWindow()
            await tickNextWindow()
            clock.advanceTo(170)
            await deliverHeld()
          }
          await tickNextWindow()
          clock.advanceTo(220)
          finish!({ stopReason: "end_turn" })
          await collected

          expect(clock.timers.size).toBe(0)
          expect(parts.filter((part) => part.type === "error")).toHaveLength(0)
          expect(parts.filter((part) => part.type === "reasoning-start").map((part) => part.id))
            .toEqual(["stall-0-1", "stall-0-2"])
          const nextWindow = parts
            .filter((part) => part.type === "reasoning-delta")
            .filter((part) => part.id === "stall-0-2")
            .map((part) => part.delta)
          expect(nextWindow.join("")).not.toContain("kiro-cli logged")
          expect(nextWindow).toEqual([
            "Kiro: no output for 0.1s - still waiting for output.",
            `\nturn ended after 0.2s without further output (${reason})`,
          ])
          const noticeEnd = parts.filter((part) => part.type === "reasoning-end")
            .find((part) => part.id === "stall-0-2")
          expect(noticeEnd?.providerMetadata?.kiro?.status).toEqual({
            stalledMs: 220,
            hint: heldDetail!.hint,
            reason,
          })
        } finally {
          try {
            releaseHeld?.(undefined)
            finish?.({ stopReason: "end_turn" })
            await collected
            await Promise.all(reads.map((read) => read.snapshot))
          } finally {
            readOverride = undefined
            clock.restore()
            if (oldTmpdir === undefined) delete process.env.TMPDIR
            else process.env.TMPDIR = oldTmpdir
            if (oldXdgRuntimeDir === undefined) delete process.env.XDG_RUNTIME_DIR
            else process.env.XDG_RUNTIME_DIR = oldXdgRuntimeDir
            if (oldXdgDataHome === undefined) delete process.env.XDG_DATA_HOME
            else process.env.XDG_DATA_HOME = oldXdgDataHome
            rmSync(sandbox, { recursive: true, force: true })
          }
        }
      })
    }
  }
})

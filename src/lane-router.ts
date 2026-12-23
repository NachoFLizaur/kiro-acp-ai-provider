// ---------------------------------------------------------------------------
// Lane Router — Per-session tool call routing for concurrent doStream() calls
// ---------------------------------------------------------------------------
//
// Routes IPC tool calls to the correct doStream() stream by correlating them
// with ACP session/update notifications via toolName + args deep equality.
//
// Single-lane fast path: when only one lane is registered (common case),
// correlation matching is skipped entirely.
// ---------------------------------------------------------------------------

import type { PendingToolCall } from "./ipc-server"
import { ToolAnnouncements, TOOL_ANNOUNCEMENT_LIMITS } from "./tool-announcements"
import { rememberToolCallArguments } from "./tool-call-identity"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PendingCorrelation {
  toolCallId: string
  toolName: string
  args: Record<string, unknown>
  timestamp: number
  serverName?: string
  hostCallId?: string
}

interface Lane {
  sessionId: string
  laneId?: string
  generation?: string
  handler: (call: PendingToolCall) => void
  pendingCorrelations: Map<string, PendingCorrelation>
  announcements: ToolAnnouncements
  modelAnnouncements?: ToolAnnouncements
  calls: Map<string, PendingToolCall>
  boundCalls: Set<string>
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const CORRELATION_BUFFER_TIMEOUT_MS = 2_000
const CORRELATION_TTL_MS = 5 * 60 * 1_000 // 5 minutes
const MAX_CANCELLED_LANES = 1_000
const MAX_PENDING_ARGUMENT_BYTES = 64 * 1024 * 1024
const MAX_SERVER_ARGUMENT_BYTES = 256 * 1024 * 1024

// ---------------------------------------------------------------------------
// Deep equality helpers
// ---------------------------------------------------------------------------

function sortKeys(obj: unknown): unknown {
  if (obj === null || typeof obj !== "object") return obj
  if (Array.isArray(obj)) return obj.map(sortKeys)
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(obj as Record<string, unknown>).sort()) {
    sorted[key] = sortKeys((obj as Record<string, unknown>)[key])
  }
  return sorted
}

/** Deep equality via JSON serialization (sufficient for plain JSON tool args). */
function deepEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b))
}

// ---------------------------------------------------------------------------
// LaneRouter
// ---------------------------------------------------------------------------

export class LaneRouter {
  private readonly lanes = new Map<string, Lane>()
  private readonly cancelledLanes = new Set<string>()
  private readonly admittedCalls = new Map<string, { call: PendingToolCall; key: string; bytes: number }>()
  private readonly argumentBytes = new Map<string, number>()
  private pendingArgumentBytes = 0

  constructor(private readonly cancelCall: (call: PendingToolCall) => void = () => {},
    private readonly owner?: (
      sessionId: string
    ) => { serverName: string; laneId: string; generation: string } | undefined,
    private readonly pending?: (call: PendingToolCall) => boolean,
    private readonly retireCall: (call: PendingToolCall) => void = () => {}) {}

  private readonly bufferedCalls: Array<{
    call: PendingToolCall
    timestamp: number
    timer: ReturnType<typeof setTimeout>
  }> = []

  // -------------------------------------------------------------------------
  // Lane lifecycle
  // -------------------------------------------------------------------------

  register(
    sessionId: string,
    handler: (call: PendingToolCall) => void,
    laneId?: string,
    generation?: string,
    modelAnnouncements?: ToolAnnouncements
  ): void {
    this.lanes.set(sessionId, {
      sessionId,
      laneId,
      generation,
      handler,
      pendingCorrelations: new Map(),
      announcements: new ToolAnnouncements(),
      modelAnnouncements,
      calls: new Map(),
      boundCalls: new Set(),
    })

    this.drainBufferedCalls()
  }

  /** Omitting the handler intentionally allows administrative cleanup of the session. */
  unregister(sessionId: string, handler?: (call: PendingToolCall) => void): void {
    if (handler && this.lanes.get(sessionId)?.handler !== handler) return
    this.lanes.delete(sessionId)
  }

  cancel(laneId: string, generation = [...this.lanes.values()].find(lane => lane.laneId === laneId)?.generation): void {
    this.cancelledLanes.add(generation === undefined ? laneId : `${laneId}\0${generation}`)
    if (this.cancelledLanes.size > MAX_CANCELLED_LANES) {
      this.cancelledLanes.delete(this.cancelledLanes.values().next().value!)
    }
    for (const { call } of [...this.admittedCalls.values()]) {
      if (call.laneId !== laneId || generation !== undefined && call.laneGeneration !== generation) continue
      if (this.bufferedCalls.some(buffered => buffered.call === call)) continue
      this.retireCall(call)
      this.withdraw(call.callId)
    }
    for (const [sessionId, lane] of this.lanes) {
      if (lane.laneId === laneId && (generation === undefined || lane.generation === generation))
        this.lanes.delete(sessionId)
    }
    for (let i = this.bufferedCalls.length - 1; i >= 0; i--) {
      const buffered = this.bufferedCalls[i]
      if (buffered.call.laneId !== laneId) continue
      if (
        generation !== undefined &&
        buffered.call.laneGeneration !== undefined &&
        buffered.call.laneGeneration !== generation
      )
        continue
      clearTimeout(buffered.timer)
      this.bufferedCalls.splice(i, 1)
      this.rejectCall(buffered.call)
    }
  }

  /** Accept calls again on a lane without generations whose prompt the SDK itself interrupted. */
  reopen(laneId: string): void {
    this.cancelledLanes.delete(laneId)
  }

  /** Update the handler for an existing lane (used during resumption). */
  updateHandler(sessionId: string, handler: (call: PendingToolCall) => void): void {
    const lane = this.lanes.get(sessionId)
    if (lane) {
      lane.handler = handler
    }
  }

  // -------------------------------------------------------------------------
  // Correlation
  // -------------------------------------------------------------------------

  /**
   * Record a pending correlation from an ACP tool_call notification.
   * Creates a "reservation" that the next matching IPC call should be
   * routed to this session's lane.
   */
  correlate(
    sessionId: string,
    toolCallId: string,
    toolName: string,
    args: Record<string, unknown>,
    serverName?: string,
  ): void {
    const lane = this.lanes.get(sessionId)
    if (!lane) return
    const owner = this.owner?.(sessionId)
    if (
      this.owner &&
      (!owner ||
        owner.laneId !== lane.laneId ||
        owner.generation !== lane.generation ||
        serverName !== owner.serverName)
    )
      return
    // Sweep stale correlations (older than TTL) whose host call is not running
    const now = Date.now()
    for (const [id, correlation] of lane.pendingCorrelations) {
      if (now - correlation.timestamp <= CORRELATION_TTL_MS) break
      if (correlation.hostCallId && lane.calls.has(correlation.hostCallId)) continue
      this.forgetToolCall(sessionId, id)
    }
    lane.announcements.accept(toolCallId, toolName, args, serverName)

    const previous = lane.pendingCorrelations.get(toolCallId)
    const correlation: PendingCorrelation = {
      toolCallId,
      toolName,
      args,
      timestamp: now,
      ...(serverName !== undefined ? { serverName } : {}),
      ...(previous?.hostCallId ? { hostCallId: previous.hostCallId } : {}),
    }
    if (lane.generation !== undefined && !correlation.hostCallId) for (const call of lane.calls.values()) {
      if (!lane.boundCalls.has(call.callId) && call.toolName === toolName && deepEqual(call.args, args)) {
        correlation.hostCallId = call.callId
        lane.boundCalls.add(call.callId)
        break
      }
    }
    lane.pendingCorrelations.delete(toolCallId)
    lane.pendingCorrelations.set(toolCallId, correlation)

    this.drainBufferedCalls()
  }

  getLaneGeneration(laneId: string): string | undefined {
    return [...this.lanes.values()].find(lane => lane.laneId === laneId)?.generation
  }

  hasToolCall(sessionId: string, toolCallId: string, serverName: string): boolean {
    return this.lanes.get(sessionId)?.pendingCorrelations.get(toolCallId)?.serverName === serverName
  }

  getHostCallId(sessionId: string, toolCallId: string): string | undefined {
    if (this.owner) return this.getOwnedHostCallId(sessionId, toolCallId, { present: false })
    return this.lanes.get(sessionId)?.pendingCorrelations.get(toolCallId)?.hostCallId
  }

  /** Check all current owners before settlement so absent or conflicting proof refuses.
   * @internal */
  getOwnedHostCallId(
    sessionId: string,
    toolCallId: string,
    identity: { present: boolean; value?: unknown }
  ): string | undefined {
    const owner = this.owner?.(sessionId), lane = this.lanes.get(sessionId)
    if (!owner || !lane || lane.laneId !== owner.laneId || lane.generation !== owner.generation) return
    if (identity.present && identity.value !== owner.serverName) return
    const correlation = lane.pendingCorrelations.get(toolCallId)
    if (correlation?.serverName !== owner.serverName || !correlation.hostCallId) return
    const call = lane.calls.get(correlation.hostCallId)
    if (
      !call ||
      call.laneId !== lane.laneId ||
      call.laneGeneration !== lane.generation ||
      this.isCancelled(call) ||
      !this.pending?.(call)
    )
      return
    return call.callId
  }

  forgetToolCall(sessionId: string, toolCallId: string): void {
    const lane = this.lanes.get(sessionId)
    lane?.pendingCorrelations.delete(toolCallId)
    lane?.announcements.release(toolCallId)
    lane?.modelAnnouncements?.release(toolCallId)
  }

  // -------------------------------------------------------------------------
  // Routing
  // -------------------------------------------------------------------------

  /** Charge identities and arguments before admission so no engine can bypass retained limits.
   * @internal */
  admit(call: PendingToolCall): boolean {
    const previous = this.admittedCalls.get(call.callId)
    if (previous) return previous.call === call
    for (const [value, limit] of [
      [call.callId, TOOL_ANNOUNCEMENT_LIMITS.idBytes],
      [call.toolName, TOOL_ANNOUNCEMENT_LIMITS.idBytes],
      [call.laneId, 4096],
      [call.laneGeneration, TOOL_ANNOUNCEMENT_LIMITS.idBytes]
    ] as const) {
      if (value !== undefined && (typeof value !== "string" || Buffer.byteLength(value) > limit)) return false
    }
    const key = call.laneId ?? ""
    let bytes: number
    try { bytes = Buffer.byteLength(JSON.stringify(call.args)) } catch { return false }
    if (
      (this.argumentBytes.get(key) ?? 0) + bytes > MAX_PENDING_ARGUMENT_BYTES ||
      this.pendingArgumentBytes + bytes > MAX_SERVER_ARGUMENT_BYTES
    )
      return false
    try { rememberToolCallArguments(call) } catch { return false }
    this.admittedCalls.set(call.callId, { call, key, bytes })
    this.argumentBytes.set(key, (this.argumentBytes.get(key) ?? 0) + bytes)
    this.pendingArgumentBytes += bytes
    return true
  }

  route(call: PendingToolCall): void {
    if (!this.admit(call)) { this.rejectCall(call); return }
    if (call.laneId !== undefined) {
      if (this.isCancelled(call)) this.rejectCall(call)
      else {
        const lane = this.findAttributedLane(call)
        if (lane) { if (this.trackCall(lane, call)) lane.handler(call) }
        else this.bufferCall(call)
      }
      return
    }
    // Fast path: single lane → skip correlation
    if (this.lanes.size === 1) {
      const [, lane] = [...this.lanes][0]
      if (lane.generation !== undefined) { this.rejectCall(call); return }
      this.consumeCorrelation(lane, call)
      lane.handler(call)
      return
    }

    if (this.lanes.size === 0) {
      this.bufferCall(call)
      return
    }

    const match = this.findMatchingLane(call)
    if (match) {
      this.consumeCorrelation(match, call)
      match.handler(call)
      return
    }

    this.bufferCall(call)
  }

  withdraw(callId: string): void {
    const admitted = this.admittedCalls.get(callId)
    if (admitted) {
      this.admittedCalls.delete(callId)
      this.pendingArgumentBytes -= admitted.bytes
      const bytes = this.argumentBytes.get(admitted.key)! - admitted.bytes
      if (bytes) this.argumentBytes.set(admitted.key, bytes)
      else this.argumentBytes.delete(admitted.key)
    }
    for (const lane of this.lanes.values()) {
      for (const [id, correlation] of lane.pendingCorrelations)
        if (correlation.hostCallId === callId) this.forgetToolCall(lane.sessionId, id)
      lane.calls.delete(callId); lane.boundCalls.delete(callId)
    }
    for (let index = this.bufferedCalls.length - 1; index >= 0; index--) {
      const buffered = this.bufferedCalls[index]
      if (buffered.call.callId !== callId) continue
      clearTimeout(buffered.timer)
      this.bufferedCalls.splice(index, 1)
    }
  }

  /** Release captured admission only after settlement so failures retain the pending charge.
   * @internal */
  settle(callId: string, resolve: () => void): void {
    const admission = this.admittedCalls.get(callId)
    resolve()
    if (admission && this.admittedCalls.get(callId) === admission) this.withdraw(callId)
  }

  private rejectCall(call: PendingToolCall): void {
    this.cancelCall(call)
    this.withdraw(call.callId)
  }

  // -------------------------------------------------------------------------
  // Internal: matching
  // -------------------------------------------------------------------------

  /**
   * Find a lane with a matching correlation (toolName + args deep equality).
   * Uses oldest correlation timestamp as tiebreaker (FIFO).
   */
  private findMatchingLane(call: PendingToolCall): Lane | null {
    let bestLane: Lane | null = null
    let bestTimestamp = Infinity

    for (const [, lane] of this.lanes) {
      if (lane.generation !== undefined) continue
      for (const [, correlation] of lane.pendingCorrelations) {
        if (
          correlation.toolName === call.toolName &&
          deepEqual(correlation.args, call.args) &&
          correlation.timestamp < bestTimestamp
        ) {
          bestLane = lane
          bestTimestamp = correlation.timestamp
        }
      }
    }

    return bestLane
  }

  private trackCall(lane: Lane, call: PendingToolCall): boolean {
    if (lane.generation === undefined) return true
    if (!lane.calls.has(call.callId) && lane.calls.size >= 1000) { this.rejectCall(call); return false }
    lane.calls.set(call.callId, call)
    for (const correlation of lane.pendingCorrelations.values()) {
      if (this.owner && correlation.serverName !== this.owner(lane.sessionId)?.serverName) continue
      if (!correlation.hostCallId && correlation.toolName === call.toolName && deepEqual(correlation.args, call.args)) {
        correlation.hostCallId = call.callId
        lane.boundCalls.add(call.callId)
        break
      }
    }
    return true
  }

  /** Remove the first matching correlation to prevent double-matching. */
  private consumeCorrelation(lane: Lane, call: PendingToolCall): void {
    for (const [id, correlation] of lane.pendingCorrelations) {
      if (
        correlation.toolName === call.toolName &&
        deepEqual(correlation.args, call.args)
      ) {
        this.forgetToolCall(lane.sessionId, id)
        return
      }
    }
  }

  // -------------------------------------------------------------------------
  // Internal: buffering
  // -------------------------------------------------------------------------

  /**
   * Buffer an IPC call with no matching correlation yet.
   * The ACP notification may arrive slightly after the IPC call.
   * On timeout, falls back to the most recently registered lane.
   */
  private bufferCall(call: PendingToolCall): void {
    const timer = setTimeout(() => {
      const idx = this.bufferedCalls.findIndex((b) => b.call.callId === call.callId)
      if (idx !== -1) {
        this.bufferedCalls.splice(idx, 1)
        this.routeFallback(call)
      }
    }, CORRELATION_BUFFER_TIMEOUT_MS)

    this.bufferedCalls.push({ call, timestamp: Date.now(), timer })
  }

  private drainBufferedCalls(): void {
    let i = 0
    while (i < this.bufferedCalls.length) {
      const buffered = this.bufferedCalls[i]

      if (buffered.call.laneId !== undefined) {
        if (this.isCancelled(buffered.call)) {
          clearTimeout(buffered.timer)
          this.bufferedCalls.splice(i, 1)
          this.rejectCall(buffered.call)
          continue
        }
        const lane = this.findAttributedLane(buffered.call)
        if (!lane) { i++; continue }
        clearTimeout(buffered.timer)
        this.bufferedCalls.splice(i, 1)
        if (this.trackCall(lane, buffered.call)) lane.handler(buffered.call)
        continue
      }

      if (this.lanes.size === 1) {
        const [, lane] = [...this.lanes][0]
        clearTimeout(buffered.timer)
        this.bufferedCalls.splice(i, 1)
        if (lane.generation !== undefined) { this.rejectCall(buffered.call); continue }
        this.consumeCorrelation(lane, buffered.call)
        lane.handler(buffered.call)
        continue
      }

      const match = this.findMatchingLane(buffered.call)
      if (match) {
        clearTimeout(buffered.timer)
        this.bufferedCalls.splice(i, 1)
        this.consumeCorrelation(match, buffered.call)
        match.handler(buffered.call)
      } else {
        i++
      }
    }
  }

  /** Fallback: route to the most recently registered lane. */
  private routeFallback(call: PendingToolCall): void {
    // Read the bridge's fixed tools-file key before fallback; missing lanes fail closed.
    if (call.laneId !== undefined) {
      const lane = this.findAttributedLane(call)
      if (lane && !this.isCancelled(call) && this.trackCall(lane, call)) lane.handler(call)
      else this.rejectCall(call)
      return
    }
    let lastLane: Lane | null = null
    for (const [, lane] of this.lanes) {
      if (lane.generation === undefined) lastLane = lane
    }

    if (lastLane) {
      lastLane.handler(call)
    } else this.rejectCall(call)
  }

  private findAttributedLane(call: Pick<PendingToolCall, "laneId">): Lane | undefined {
    return [...this.lanes.values()].find((lane) => lane.laneId === call.laneId)
  }

  /** Check markers and generation before routing so stale snapshots refuse delivery. */
  isCancelled(call: Pick<PendingToolCall, "laneId" | "laneGeneration">): boolean {
    const laneId = call.laneId!
    if (this.cancelledLanes.has(laneId)) return true
    const current = this.findAttributedLane(call)?.generation
    if (current !== undefined && call.laneGeneration !== current) return true
    return call.laneGeneration !== undefined && this.cancelledLanes.has(`${laneId}\0${call.laneGeneration}`)
  }

  getLaneCount(): number {
    return this.lanes.size
  }

  getBufferedCallCount(): number {
    return this.bufferedCalls.length
  }

  clear(): void {
    for (const callId of this.admittedCalls.keys()) this.withdraw(callId)
    for (const buffered of this.bufferedCalls) {
      clearTimeout(buffered.timer)
    }
    this.bufferedCalls.length = 0
    this.lanes.clear()
    this.cancelledLanes.clear()
  }
}

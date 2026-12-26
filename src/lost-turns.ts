import type { ContinuationHistory } from "./continuation-history"
import type { PendingToolCall } from "./ipc-server"
import type { PdfTurn } from "./pdf-documents"
import type { TurnRegistry } from "./turn-registry"

/** The conversation that made a tool call; copies of a conversation keep the same call ids. */
export interface CallOwner {
  affinityId?: string
  conversationAffinity?: string
  hostSessionId?: string
  sessionId?: string
  /** Proof for conversations without any id. */
  anonymous?: { history?: ContinuationHistory; calls: ReadonlyMap<string, PendingToolCall> }
}

/** A tool turn whose Kiro session was lost while the host was still running its calls. */
export interface LostTurn extends CallOwner {
  sessionId: string
  detached?: boolean
  pdfs?: PdfTurn
  signal?: AbortSignal
}

export interface LostCall {
  turn: LostTurn
  state: "waiting" | "replayed" | "cancelled"
}

const MAX_LOST_CALLS = 1_000
const lostCalls = new WeakMap<object, Map<string, LostCall>>()
const MAX_OWNED_CALLS = 4_000
const callOwners = new WeakMap<object, Map<string, { conversation: CallOwner; cancelled?: boolean }>>()
const batches = new WeakMap<LostTurn, { calls: Set<LostCall>; release?: () => void }>()

function wait(calls: LostCall[], registry: TurnRegistry | undefined): void {
  for (const call of calls) {
    call.state = "waiting"
    const { turn } = call, batch = batches.get(turn) ?? { calls: new Set<LostCall>() }
    batches.set(turn, batch)
    batch.calls.add(call)
    if (batch.release || !registry || !turn.hostSessionId) continue
    const abort = new AbortController()
    turn.signal = abort.signal
    registry.track(abort, turn.hostSessionId, () => { for (const waiting of [...batch.calls]) settle(waiting, "cancelled") })
    batch.release = () => registry.release(abort)
  }
}

/** The turn stays cancellable while any of its calls waits. */
function settle(call: LostCall, state: LostCall["state"]): void {
  call.state = state
  const batch = batches.get(call.turn)
  batch?.calls.delete(call)
  if (!batch || batch.calls.size > 0) return
  batch.release?.()
  batch.release = undefined
}

/** Remember the calls of a lost turn and keep it cancellable until a replay carries their results. */
export function rememberLostTurn(
  owner: object,
  callIds: Iterable<string>,
  turn: Omit<LostTurn, "signal">,
  registry?: TurnRegistry
): void {
  const calls = lostCalls.get(owner) ?? new Map<string, LostCall>()
  lostCalls.set(owner, calls)
  const ids = [...callIds].filter(id => !calls.has(id) && !cancelledAlone(owner, id))
  if (!ids.length) return
  const lost: LostTurn = { ...turn }
  const added = ids.map((id): LostCall => {
    const call: LostCall = { turn: lost, state: "waiting" }
    calls.set(id, call)
    return call
  })
  wait(added, registry)
  while (calls.size > MAX_LOST_CALLS) {
    const [id, oldest] = calls.entries().next().value!
    calls.delete(id)
    settle(oldest, oldest.state)
  }
}

export function rememberCallOwner(owner: object, callIds: Iterable<string>, conversation: CallOwner): void {
  const calls = callOwners.get(owner) ?? new Map<string, { conversation: CallOwner; cancelled?: boolean }>()
  callOwners.set(owner, calls)
  for (const id of callIds) calls.set(id, { conversation })
  while (calls.size > MAX_OWNED_CALLS) calls.delete(calls.keys().next().value!)
}

export function callOwner(owner: object, callId: string): CallOwner | undefined {
  return lostTurn(owner, callId)?.turn ?? callOwners.get(owner)?.get(callId)?.conversation
}

/** Tell a call that was cancelled while its session lives from one that ended with its session. */
export function noteRetiredCall(owner: object, callId: string, usable: (sessionId: string) => boolean): void {
  const call = callOwners.get(owner)?.get(callId), sessionId = call?.conversation.sessionId
  // A closed bridge retires its calls just before it fails the session.
  if (sessionId) queueMicrotask(() => { call.cancelled ||= usable(sessionId) })
}

export function cancelledAlone(owner: object, callId: string): boolean {
  return callOwners.get(owner)?.get(callId)?.cancelled === true
}

export function lostTurn(owner: object, callId: string): LostCall | undefined {
  return lostCalls.get(owner)?.get(callId)
}

/** Mark the waiting calls behind these results as replayed; a failed prompt makes them wait again. */
export function replayLostTurns(
  owner: object,
  callIds: Iterable<string>,
  prompt: Promise<{ stopReason: string }>,
  signal: AbortSignal,
  registry?: TurnRegistry
): LostTurn[] {
  const calls = lostCalls.get(owner)
  if (!calls?.size) return []
  const replayed = [...callIds].flatMap(id => calls.get(id) ?? []).filter(call => call.state === "waiting")
  for (const call of replayed) settle(call, "replayed")
  if (replayed.length) void prompt.catch(() => {
    if (!signal.aborted) wait(replayed.filter(call => call.state === "replayed"), registry)
  })
  return [...new Set(replayed.map(call => call.turn))]
}

/** A cleared or closed session must not come back through a late tool result. */
export function cancelLostTurns(owner: object, sessionId: string): void {
  for (const call of lostCalls.get(owner)?.values() ?? [])
    if (call.turn.sessionId === sessionId && call.state === "waiting") settle(call, "cancelled")
}

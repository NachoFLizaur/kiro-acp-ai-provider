import type { TurnRegistry } from "./turn-registry"

/** A tool turn whose Kiro session was lost while the host was still running its calls. */
export interface LostTurn {
  sessionId: string
  affinityId?: string
  conversationAffinity?: string
  hostSessionId?: string
  detached?: boolean
  signal?: AbortSignal
}

export interface LostCall {
  turn: LostTurn
  state: "waiting" | "replayed" | "cancelled"
}

const MAX_LOST_CALLS = 1_000
const lostCalls = new WeakMap<object, Map<string, LostCall>>()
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
  const ids = [...callIds].filter(id => !calls.has(id))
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

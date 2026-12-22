import type { TurnRegistry } from "./turn-registry"

/** A tool turn whose Kiro session was lost while the host was still running its calls. */
export interface LostTurn {
  sessionId: string
  affinityId?: string
  conversationAffinity?: string
  hostSessionId?: string
  detached?: boolean
  state: "waiting" | "replayed" | "cancelled"
  signal?: AbortSignal
}

const MAX_LOST_CALLS = 1_000
const turns = new WeakMap<object, Map<string, LostTurn>>()
const releases = new WeakMap<LostTurn, () => void>()

function wait(turn: LostTurn, registry: TurnRegistry | undefined): void {
  turn.state = "waiting"
  if (!registry || !turn.hostSessionId) return
  const abort = new AbortController()
  turn.signal = abort.signal
  registry.track(abort, turn.hostSessionId, () => { turn.state = "cancelled" })
  releases.set(turn, () => registry.release(abort))
}

/** Remember the calls of a lost turn and keep it cancellable until a replay carries their results. */
export function rememberLostTurn(
  owner: object,
  callIds: Iterable<string>,
  turn: Omit<LostTurn, "state" | "signal">,
  registry?: TurnRegistry
): void {
  const calls = turns.get(owner) ?? new Map<string, LostTurn>()
  turns.set(owner, calls)
  const ids = [...callIds].filter(id => !calls.has(id))
  if (!ids.length) return
  const lost: LostTurn = { ...turn, state: "waiting" }
  wait(lost, registry)
  for (const id of ids) calls.set(id, lost)
  while (calls.size > MAX_LOST_CALLS) {
    const [id, oldest] = calls.entries().next().value!
    calls.delete(id)
    releases.get(oldest)?.()
  }
}

export function lostTurn(owner: object, callId: string): LostTurn | undefined {
  return turns.get(owner)?.get(callId)
}

/** Mark the waiting turns behind these results as replayed; a failed prompt makes them wait again. */
export function replayLostTurns(
  owner: object,
  callIds: Iterable<string>,
  prompt: Promise<{ stopReason: string }>,
  signal: AbortSignal,
  registry?: TurnRegistry
): LostTurn[] {
  const calls = turns.get(owner)
  if (!calls?.size) return []
  const replayed = [...new Set([...callIds].flatMap(id => calls.get(id) ?? []))].filter(turn => turn.state === "waiting")
  for (const turn of replayed) {
    turn.state = "replayed"
    releases.get(turn)?.()
  }
  const settle = (failed: boolean): void => {
    for (const turn of replayed) {
      if (turn.state !== "replayed") continue
      if (signal.aborted) turn.state = "cancelled"
      else if (failed) wait(turn, registry)
    }
  }
  if (replayed.length) void prompt.then(() => settle(false), () => settle(true))
  return replayed
}

/** A cleared or closed session must not come back through a late tool result. */
export function cancelLostTurns(owner: object, sessionId: string): void {
  for (const turn of turns.get(owner)?.values() ?? []) {
    if (turn.sessionId !== sessionId || turn.state !== "waiting") continue
    turn.state = "cancelled"
    releases.get(turn)?.()
  }
}

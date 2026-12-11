/** The OpenCode session id from x-opencode-session-id, not the Kiro id from getSessionId(). */
export interface CancelTurnOptions {
  sessionId: string
}

interface Turn {
  sessionId: string
  cancel: () => void
  calls: Set<string>
}

export class TurnRegistry {
  private readonly turns = new Map<AbortController, Turn>()

  track(abort: AbortController, sessionId: string, cancel: () => void): Turn {
    const turn = this.turns.get(abort) ?? { sessionId, cancel, calls: new Set<string>() }
    turn.cancel = cancel
    this.turns.set(abort, turn)
    return turn
  }

  release(abort: AbortController): void {
    this.turns.delete(abort)
  }

  cancel({ sessionId }: CancelTurnOptions): boolean {
    let cancelled = false
    for (const [abort, turn] of this.turns) {
      // Match the recorded host id before mutation; remove it before abort callbacks run.
      if (turn.sessionId !== sessionId) continue
      this.turns.delete(abort)
      cancelled = true
      abort.abort()
      turn.cancel()
    }
    return cancelled
  }
}

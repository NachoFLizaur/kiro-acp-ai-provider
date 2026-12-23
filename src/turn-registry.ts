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
  /** Every accepted request that has not sent its prompt yet, with the calls whose results it brings. */
  readonly starting = new Map<AbortSignal, { key: string; beside?: boolean; brought: string[] }>()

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
    // The callbacks can release other turns, and a request that they start is not meant.
    for (const [abort, turn] of [...this.turns]) {
      if (turn.sessionId !== sessionId || this.turns.get(abort) !== turn) continue
      this.turns.delete(abort)
      cancelled = true
      abort.abort()
      turn.cancel()
    }
    return cancelled
  }
}

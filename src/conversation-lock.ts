const queues = new WeakMap<object, Map<string, Promise<void>>>()

/** Serialize one owner's conversation setup; aborting a waiter preserves its predecessor, while absent keys never share a queue. */
export async function withConversationLock<T>(owner: object, key: string | undefined, signal: AbortSignal | undefined, action: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted()
  if (!key) return action()
  const locks = queues.get(owner) ?? new Map<string, Promise<void>>()
  queues.set(owner, locks)
  const previous = locks.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const current = previous.then(() => gate)
  locks.set(key, current)
  let abort: (() => void) | undefined
  const cancelled = signal ? new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
  }) : undefined
  try {
    await (cancelled ? Promise.race([previous, cancelled]) : previous)
    signal?.throwIfAborted()
    return await action()
  } finally {
    if (abort) signal?.removeEventListener("abort", abort)
    release()
    void current.then(() => {
      if (locks.get(key) === current) locks.delete(key)
      if (!locks.size && queues.get(owner) === locks) queues.delete(owner)
    })
  }
}

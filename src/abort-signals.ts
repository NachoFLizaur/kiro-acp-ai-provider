type Combine = (signals: AbortSignal[]) => AbortSignal

// Keeps a controller alive exactly as long as its signal; Node 20.0 to 20.2 lack AbortSignal.any.
const controllers = new WeakMap<AbortSignal, AbortController>()
const detach = new FinalizationRegistry<() => void>(release => release())

function combine(signals: AbortSignal[]): AbortSignal {
  const controller = new AbortController(), target = new WeakRef(controller)
  controllers.set(controller.signal, controller)
  const aborted = signals.find(signal => signal.aborted)
  if (aborted) {
    controller.abort(aborted.reason)
    return controller.signal
  }
  const listeners = signals.map(signal => ({ signal, listener: () => {
    release()
    target.deref()?.abort(signal.reason)
  } }))
  const release = () => { for (const { signal, listener } of listeners) signal.removeEventListener("abort", listener) }
  for (const { signal, listener } of listeners) signal.addEventListener("abort", listener)
  detach.register(controller, release)
  return controller.signal
}

/** Abort when any given signal aborts, with its reason; absent signals are ignored. */
export function anyAbortSignal(...sources: Array<AbortSignal | undefined>): AbortSignal {
  const signals = sources.filter(signal => signal !== undefined)
  if (signals.length === 1) return signals[0]
  const native = (AbortSignal as { any?: Combine }).any
  return native ? native.call(AbortSignal, signals) : combine(signals)
}

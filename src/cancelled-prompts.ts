const CANCEL_LIMIT_MS = 5000

interface OpenPrompt { sent: Promise<unknown>; signal: AbortSignal }

const clients = new WeakMap<object, Map<string, OpenPrompt>>()

/** Remember an open prompt per client, since every model on a client shares its native sessions. */
export function trackPrompt(client: object, sessionId: string, sent: Promise<unknown>, signal: AbortSignal): void {
  const open = clients.get(client) ?? new Map<string, OpenPrompt>(), prompt = { sent, signal }
  clients.set(client, open.set(sessionId, prompt))
  const forget = () => {
    if (open.get(sessionId) === prompt) open.delete(sessionId)
    if (!open.size && clients.get(client) === open) clients.delete(client)
  }
  void sent.then(forget, forget)
}

/** Whether a prompt of this session runs that nobody has cancelled. */
export function promptRunning(client: object, sessionId: string): boolean {
  return clients.get(client)?.get(sessionId)?.signal.aborted === false
}

/** Wait, bounded, until Kiro ends a cancelled prompt; undefined when none is open or it still runs. */
export function cancelledPromptEnd(
  client: object,
  sessionId: string,
  signal?: AbortSignal
): Promise<"ended" | "aborted" | "timeout"> | undefined {
  const prompt = clients.get(client)?.get(sessionId)
  if (!prompt?.signal.aborted) return
  return new Promise(resolve => {
    const finish = (result: "ended" | "aborted" | "timeout") => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
      resolve(result)
    }
    const abort = () => finish("aborted")
    const timer = setTimeout(() => finish("timeout"), CANCEL_LIMIT_MS)
    // Let the stream of the ended prompt release its lane and tools file first.
    const ended = () => { setImmediate(() => finish("ended")) }
    void prompt.sent.then(ended, ended)
    if (signal?.aborted) abort()
    else signal?.addEventListener("abort", abort, { once: true })
  })
}

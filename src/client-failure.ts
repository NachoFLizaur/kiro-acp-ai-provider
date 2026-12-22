import type { ACPClient } from "./acp-client"

const failed = new WeakSet<ACPClient>()
const interrupted = new WeakMap<ACPClient, Set<string>>()
const watchedSends = new WeakMap<ACPClient, Map<string, { sent: boolean }>>()
const MAX_INTERRUPTED_SESSIONS = 64

/** Record unresolved session IDs at failure before rejection; retain the newest 64.
 * Overflow forgets the oldest crash-only replay marker; restarts clear only the transport flag. */
export function processFailed(client: ACPClient, value: boolean, sessions: Iterable<string> = []): void {
  if (value) {
    failed.add(client)
    const lost = interrupted.get(client) ?? new Set<string>()
    for (const session of sessions) {
      lost.delete(session)
      lost.add(session)
      if (lost.size > MAX_INTERRUPTED_SESSIONS) lost.delete(lost.values().next().value!)
    }
    interrupted.set(client, lost)
  }
  else failed.delete(client)
}

export function hasLostProcess(client: ACPClient): boolean {
  return failed.has(client)
}

export function hasLostPrompt(client: ACPClient, sessionId: string): boolean {
  return interrupted.get(client)?.has(sessionId) === true
}

/** Tell whether a prompt was written: the client consumes the session's marker only then. */
export function watchPromptSend(client: ACPClient, sessionId: string): () => boolean {
  const watched = watchedSends.get(client) ?? new Map<string, { sent: boolean }>()
  const send = { sent: false }
  watchedSends.set(client, watched.set(sessionId, send))
  return () => {
    if (watched.get(sessionId) === send) watched.delete(sessionId)
    return send.sent
  }
}

export function consumeLostPrompt(client: ACPClient, sessionId: string): boolean {
  const send = watchedSends.get(client)?.get(sessionId)
  if (send) send.sent = true
  const lost = interrupted.get(client)
  const consumed = lost?.delete(sessionId) ?? false
  if (lost?.size === 0) interrupted.delete(client)
  return consumed
}

export function forgetLostPrompts(client: ACPClient): void {
  interrupted.delete(client)
}

/** Preserve crash markers across fallback teardown so recovery can still find lost turns. */
export async function preserveLostPrompts(client: ACPClient, action: () => Promise<void>): Promise<void> {
  const previous = interrupted.get(client)
  try { await action() }
  finally {
    const current = interrupted.get(client)
    if (previous && previous !== current) {
      for (const id of current ?? []) previous.add(id)
      while (previous.size > MAX_INTERRUPTED_SESSIONS) previous.delete(previous.values().next().value!)
      if (previous.size) interrupted.set(client, previous)
    }
  }
}

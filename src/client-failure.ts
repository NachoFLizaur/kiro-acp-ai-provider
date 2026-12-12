import type { ACPClient } from "./acp-client"

const failed = new WeakSet<ACPClient>()
const interrupted = new WeakMap<ACPClient, Set<string>>()

export function processFailed(client: ACPClient, value: boolean, sessions: Iterable<string> = []): void {
  if (value) {
    failed.add(client)
    const lost = interrupted.get(client) ?? new Set<string>()
    for (const session of sessions) lost.add(session)
    interrupted.set(client, lost)
  }
  else failed.delete(client)
}

export function hasLostProcess(client: ACPClient): boolean {
  return failed.has(client)
}

export function consumeLostPrompt(client: ACPClient, sessionId: string): boolean {
  return interrupted.get(client)?.delete(sessionId) ?? false
}

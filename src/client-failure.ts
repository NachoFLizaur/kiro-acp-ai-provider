import type { ACPClient } from "./acp-client"

const failed = new WeakSet<ACPClient>()

export function processFailed(client: ACPClient, value: boolean): void {
  if (value) failed.add(client)
  else failed.delete(client)
}

export function hasLostProcess(client: ACPClient): boolean {
  return failed.has(client)
}

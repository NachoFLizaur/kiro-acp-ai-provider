import type { ACPClient } from "./acp-client"

const environments = new WeakMap<ACPClient, () => Record<string, string> | undefined>()

export function observeEnvironment(client: ACPClient, read: () => Record<string, string> | undefined): void {
  environments.set(client, read)
}

export function clientEnvironment(client: ACPClient): Record<string, string> | undefined {
  return environments.get(client)?.()
}

import { createHash } from "node:crypto"
import type { PendingToolCall } from "./ipc-server"

const identities = new WeakMap<PendingToolCall, string>()

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical((value as Record<string, unknown>)[key])]))
  return value
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex")
}

/** @internal Capture admitted JSON arguments before withdrawal can clear the shared object; retain only a digest. */
export function rememberToolCallArguments(call: PendingToolCall): void {
  identities.set(call, fingerprint(call.args))
}

/** @internal Compare the admission digest at continuation time; uncaptured calls use their still-resident arguments. */
export function toolCallArgumentsMatch(call: PendingToolCall, input: unknown): boolean {
  return fingerprint(input) === (identities.get(call) ?? fingerprint(call.args))
}

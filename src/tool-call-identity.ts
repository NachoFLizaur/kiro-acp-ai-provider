import { createHash } from "node:crypto"
import type { PendingToolCall } from "./ipc-server"

const identities = new WeakMap<PendingToolCall, string>()

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map(key => [key, canonical((value as Record<string, unknown>)[key])])
    )
  return value
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex")
}

/** @internal Hash before withdrawal so cleared shared arguments cannot erase admission identity. */
export function rememberToolCallArguments(call: PendingToolCall): void {
  identities.set(call, fingerprint(call.args))
}

/** @internal Use the saved digest so withdrawal cannot erase continuation identity. */
export function toolCallArgumentsMatch(call: PendingToolCall, input: unknown): boolean {
  return fingerprint(input) === (identities.get(call) ?? fingerprint(call.args))
}

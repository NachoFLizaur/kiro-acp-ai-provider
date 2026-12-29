import { homedir } from "node:os"
import { join } from "node:path"
import { KiroACPError } from "./acp-errors"
import { variable } from "./kiro-command"

const API_KEY_MASK = "[redacted]"
// Kiro's keys are far longer; masking a shorter value would garble unrelated text.
const MIN_MASKED_LENGTH = 8
// Real error data has a few levels; deeper ones could overflow the stack.
const MAX_MASKED_DEPTH = 100
const MAX_REMEMBERED_KEYS = 32

/** The KIRO_API_KEY that kiro-cli gets with these overrides; a blank value counts as no key. */
export function effectiveApiKey(overrides?: Record<string, string>): string | undefined {
  return variable({ ...process.env, ...overrides }, "KIRO_API_KEY")?.trim() || undefined
}

const startedKeys = new WeakMap<object, { key: string; since: number }>()
const allStartedKeys = new Set<string>()

/** Remember the key a client's process starts with: the host may change its own environment afterwards. */
export function rememberApiKey(client: object, key: string | undefined): void {
  startedKeys.delete(client)
  if (!key) return
  startedKeys.set(client, { key, since: Date.now() })
  allStartedKeys.delete(key)
  allStartedKeys.add(key)
  if (allStartedKeys.size > MAX_REMEMBERED_KEYS) allStartedKeys.delete(allStartedKeys.values().next().value!)
}

export function startedApiKey(client: object): string | undefined {
  return startedKeys.get(client)?.key
}

/** When the client's process started, if it started with a key. */
export function apiKeyStartTime(client: object): number | undefined {
  return startedKeys.get(client)?.since
}

export function rejectedKeyError(): KiroACPError {
  return new KiroACPError("Kiro rejected the API key", -1, { reason: "api-key-rejected" })
}

/** The host's own values of the directories that the overrides change for a key; version managers find `node` through them. */
export function hostDirectories(client: object, overrides?: Record<string, string>): Record<string, string> {
  if (!startedApiKey(client)) return {}
  const HOME = process.env.HOME || homedir()
  const host = { HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME || join(HOME, ".local", "share") }
  return Object.fromEntries(Object.entries(host).filter(([name, value]) => (overrides?.[name] ?? value) !== value))
}

/** Replace the key in a string, or in every string of a JSON value; without a key the value is returned as it is. */
export function maskApiKey<T>(value: T, key: string | undefined, depth?: number): T
export function maskApiKey(value: unknown, key: string | undefined, depth = 0): unknown {
  if (!key || key.length < MIN_MASKED_LENGTH) return value
  if (typeof value === "string") return value.replaceAll(key, API_KEY_MASK)
  if (typeof value !== "object" || value === null) return value
  if (depth === MAX_MASKED_DEPTH) return API_KEY_MASK
  if (Array.isArray(value)) return value.map(entry => maskApiKey(entry, key, depth + 1))
  return Object.fromEntries(Object.entries(value).map(([name, entry]) => [maskApiKey(name, key), maskApiKey(entry, key, depth + 1)]))
}

/** Mask the client's own key and those of the others, for a log that their processes share. */
export function maskStartedKeys(text: string, ownKey = ""): string {
  // A key can be the beginning of a longer one.
  return [...allStartedKeys, ownKey].sort((a, b) => b.length - a.length).reduce((masked, key) => maskApiKey(masked, key), text)
}

/** Leave out an ending that begins the key, because the rest may still arrive. Up to three characters can be any text. */
export function withoutPartialKey(text: string, key: string | undefined): string {
  if (!key || key.length < MIN_MASKED_LENGTH) return text
  for (let length = key.length - 1; length > 3; length--) if (text.endsWith(key.slice(0, length))) return text.slice(0, -length)
  return text
}

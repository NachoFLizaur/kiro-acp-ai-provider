import { existsSync } from "node:fs"
import { execFile, execFileSync } from "node:child_process"
import { homedir } from "node:os"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { effectiveApiKey, startedApiKey } from "./api-key"
import { kiroLaunch, neutralKiroCwd, resolveKiroExecutable } from "./kiro-command"

export interface AuthStatus {
  installed: boolean
  authenticated: boolean
  /**
   * Present (always `true`) when `authenticated: false` is a default rather
   * than evidence, so it must not be taken for a logout:
   * - with `installed: true`, `whoami` timed out or could not be started;
   * - with `installed: false` (since 4.2.1), `--version` failed although
   *   kiro-cli is not missing, for example without execute permission.
   * @since 3.3.0
   */
  inconclusive?: true
  version?: string
  tokenPath?: string
}

/**
 * Options for `verifyAuthAsync()`.
 * @since 3.3.0
 */
export interface VerifyAuthOptions {
  /** Environment overrides, memoized separately from the default account. @since 3.4.0 */
  env?: Record<string, string>
  /**
   * Skip a warm memo and run a new probe. A probe already in flight is joined
   * rather than duplicated. The result replaces the memo shared with the sync
   * `verifyAuth()`, so a following default call on either path reads it.
   * Default: `false`.
   */
  fresh?: boolean
}

// Bounded timeouts for the two synchronous probes. Cold Windows launches can be
// slow even for `--version`; `whoami` may also do a network token refresh.
const VERSION_TIMEOUT_MS = 10000
const WHOAMI_TIMEOUT_MS = 10000

// Short-TTL memoization of verifyAuth(). It runs two blocking spawns on the hot
// -32603 error path, so a burst of failures would otherwise re-spawn every time.
// TTL is short so a real login/logout is reflected almost immediately.
const AUTH_CACHE_TTL_MS = 5000
let authCache: { value: AuthStatus; expiresAt: number } | null = null
interface EnvMemo { value?: AuthStatus; expiresAt: number; inflight?: Promise<AuthStatus> }
const envMemos = new Map<string, EnvMemo>()
const MAX_ENV_MEMOS = 32

function envMemo(env: Record<string, string>, workspace?: string): EnvMemo {
  const key = createHash("sha256")
    .update(JSON.stringify([workspace, Object.entries(env).sort(([a], [b]) => a.localeCompare(b))]))
    .digest("hex")
  const entry = envMemos.get(key) ?? { expiresAt: 0 }
  envMemos.delete(key)
  envMemos.set(key, entry)
  if (envMemos.size > MAX_ENV_MEMOS) envMemos.delete(envMemos.keys().next().value!)
  return entry
}

/**
 * Drop the memoized verifyAuth()/verifyAuthAsync() result so the next call
 * re-probes. Deliberately does not cancel an in-flight async probe; see
 * verifyAuthAsync: the probe still completes and re-memos its result.
 */
export function resetAuthCache(): void {
  authCache = null
  envMemos.clear()
}

/**
 * Extract the first balanced JSON object from text via brace matching.
 *
 * `whoami --format json` appends a non-JSON "Profile:" trailer, so the whole
 * output cannot be parsed. String literals are tracked (with escape handling) so
 * a "}" inside a value cannot close the object early. Returns the object
 * substring, or null when there is no balanced close.
 */
function extractFirstJsonObject(text: string): string | null {
  const start = text.indexOf("{")
  if (start === -1) return null

  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === "{") {
      depth++
    } else if (ch === "}") {
      depth--
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return null // no balanced close
}

/**
 * True if and only if `text` has a parseable auth object with a non-empty `accountType`.
 * Logged out is `{"account":null}`; non-JSON/unparseable is treated as logged out.
 */
function hasAuthenticatedAccount(text: string): boolean {
  const json = extractFirstJsonObject(text)
  if (!json) return false
  try {
    const parsed = JSON.parse(json) as { accountType?: unknown }
    return typeof parsed.accountType === "string" && parsed.accountType.trim() !== ""
  } catch {
    return false // not valid JSON
  }
}

/**
 * Decide auth state from whoami output. stdout is primary; fall back to stderr
 * in case a future kiro-cli writes the JSON there.
 */
function parseWhoamiAuthenticated(stdout: string, stderr = ""): boolean {
  return hasAuthenticatedAccount(stdout) || hasAuthenticatedAccount(stderr)
}

function isTimeoutError(err: unknown): boolean {
  const e = err as { code?: unknown; signal?: unknown }
  return e?.code === "ETIMEDOUT" || e?.signal === "SIGTERM"
}

/**
 * True for a spawn failure (the command never ran): execFile/execFileSync
 * report those with a string `code` such as `ENOENT` or `EACCES` and no
 * numeric exit `status`. A process that ran and exited non-zero carries a
 * numeric `status` (sync) or a numeric `code` (async) and is not a spawn
 * error.
 */
function isSpawnError(err: unknown): boolean {
  const e = err as { code?: unknown; status?: unknown }
  return typeof e?.code === "string" && typeof e?.status !== "number"
}

/** True when there is no kiro-cli to run. A deleted current directory is an `ENOENT` too, but of another call. */
function isMissingExecutable(err: unknown): boolean {
  const e = err as { code?: unknown; syscall?: unknown }
  return e?.code === "ENOENT" && (typeof e.syscall !== "string" || e.syscall.startsWith("spawn"))
}

// ---------------------------------------------------------------------------
// Shared probe core. The sync (verifyAuth) and async (verifyAuthAsync) paths
// differ only in spawn mechanics (execFileSync vs callback execFile); every
// probe decision — version gate, whoami parse with throw-path recovery, and
// token-file existence — lives once in the derive* helpers below. The two
// drivers (probeAuth / probeAuthAsync) are deliberately thin, symmetric
// sequencers over those helpers (chosen over a generic sync/async core so the
// sync path stays genuinely synchronous without Promise indirection).
// ---------------------------------------------------------------------------

/** Result of one spawn attempt, normalized across the sync/async adapters. */
interface ExecOutcome {
  stdout: string
  stderr: string
  error: unknown // undefined on success
}

/**
 * Version step (install gate): success => installed with a trimmed version;
 * timeout => the command launched but did not answer quickly enough, so it is
 * not a missing install (version unknown); any other failure => not installed,
 * and `inconclusive` unless the executable is really missing.
 */
function deriveVersionStep(outcome: ExecOutcome): { installed: boolean; version?: string; inconclusive?: true } {
  if (outcome.error === undefined) return { installed: true, version: outcome.stdout.trim() }
  if (isTimeoutError(outcome.error)) return { installed: true }
  return { installed: false, ...(isMissingExecutable(outcome.error) ? {} : { inconclusive: true as const }) }
}

/**
 * Whoami step (auth authority): on success parse stdout alone; on failure
 * parse the captured stdout and stderr before concluding logged-out (kiro-cli
 * may exit non-zero while still printing the auth JSON). The exit code alone
 * never decides the outcome.
 *
 * A logged-out verdict is `inconclusive` when whoami never answered: the
 * spawn timed out or failed outright (see isSpawnError). A non-zero exit with
 * output, or any parseable authenticated answer, is definitive.
 */
function deriveWhoamiStep(outcome: ExecOutcome): { authenticated: boolean; inconclusive?: true } {
  if (outcome.error === undefined) return { authenticated: parseWhoamiAuthenticated(outcome.stdout) }
  const authenticated = parseWhoamiAuthenticated(outcome.stdout, outcome.stderr)
  if (authenticated) return { authenticated }
  if (isTimeoutError(outcome.error) || isSpawnError(outcome.error)) {
    return { authenticated: false, inconclusive: true }
  }
  return { authenticated: false }
}

/** Token-file step: report the path only when the file exists. */
function deriveTokenPath(env?: Record<string, string>): string | undefined {
  const tokenPath = join(env?.HOME ?? env?.USERPROFILE ?? homedir(), ".aws", "sso", "cache", "kiro-auth-token.json")
  return existsSync(tokenPath) ? tokenPath : undefined
}

/**
 * Sync exec adapter: execFileSync with piped stdio and bounded timeouts. On the
 * throw path execFileSync attaches captured stdout/stderr to the error, so
 * they are read from the error object and coerced into the outcome.
 */
function execSyncOutcome(
  args: readonly string[],
  timeoutMs: number,
  env?: Record<string, string>,
  workspace?: string
): ExecOutcome {
  try {
    const environment = { ...process.env, ...env }
    const launch = kiroLaunch(resolveKiroExecutable(environment, [process.cwd(), workspace ?? []].flat()), environment)
    const { command, ...options } = launch
    const stdout = execFileSync(command, args as string[], {
      stdio: ["pipe", "pipe", "pipe"],
      timeout: timeoutMs,
      ...options,
      cwd: neutralKiroCwd(),
    }).toString()
    return { stdout, stderr: "", error: undefined }
  } catch (err) {
    const e = err as { stdout?: Buffer | string | null; stderr?: Buffer | string | null }
    return {
      stdout: e?.stdout != null ? e.stdout.toString() : "",
      stderr: e?.stderr != null ? e.stderr.toString() : "",
      error: err,
    }
  }
}

/**
 * Async exec adapter: callback-style execFile wrapped in a Promise (node
 * builtins only, so the package keeps zero runtime dependencies). The callback
 * delivers captured stdout/stderr even on error, and execFile's timeout kill
 * surfaces as `signal: "SIGTERM"`, which isTimeoutError already classifies.
 * Never rejects.
 */
function execAsyncOutcome(
  args: readonly string[],
  timeoutMs: number,
  env?: Record<string, string>
): Promise<ExecOutcome> {
  let launch: ReturnType<typeof kiroLaunch>
  let cwd: string
  try {
    const environment = { ...process.env, ...env }
    launch = kiroLaunch(resolveKiroExecutable(environment, process.cwd()), environment)
    cwd = neutralKiroCwd()
  } catch (error) { return Promise.resolve({ stdout: "", stderr: "", error }) }
  const { command, ...options } = launch
  return new Promise((resolve) => {
    execFile(
      command,
      args as string[],
      {
        timeout: timeoutMs,
        ...options,
        cwd,
      },
      (error, stdout, stderr) => {
        resolve({
          stdout: stdout?.toString() ?? "",
          stderr: stderr?.toString() ?? "",
          error: error ?? undefined,
        })
      },
    )
  })
}

/**
 * Spawn `kiro-cli --version` then `whoami --format json` and derive an
 * AuthStatus. Factored out of verifyAuth so the cache covers every return path.
 * Thin sync driver over the shared derive* decision helpers.
 */
function probeAuth(env?: Record<string, string>, workspace?: string): AuthStatus {
  const versionStep = deriveVersionStep(execSyncOutcome(["--version"], VERSION_TIMEOUT_MS, env, workspace))
  if (!versionStep.installed) return { ...versionStep, authenticated: false }

  const whoamiStep = deriveWhoamiStep(
    execSyncOutcome(["whoami", "--format", "json"], WHOAMI_TIMEOUT_MS, env, workspace),
  )

  return assembleStatus(versionStep, whoamiStep, env)
}

/**
 * Async twin of probeAuth: identical decisions via the same derive* helpers,
 * but the spawns go through the non-blocking execFile adapter. Never rejects.
 */
async function probeAuthAsync(env?: Record<string, string>): Promise<AuthStatus> {
  const versionStep = deriveVersionStep(await execAsyncOutcome(["--version"], VERSION_TIMEOUT_MS, env))
  if (!versionStep.installed) return { ...versionStep, authenticated: false }

  const whoamiStep = deriveWhoamiStep(
    await execAsyncOutcome(["whoami", "--format", "json"], WHOAMI_TIMEOUT_MS, env),
  )

  return assembleStatus(versionStep, whoamiStep, env)
}

/** Final AuthStatus for an installed kiro-cli; `inconclusive` is only ever present as `true`. */
function assembleStatus(
  versionStep: { version?: string },
  whoamiStep: { authenticated: boolean; inconclusive?: true },
  env?: Record<string, string>,
): AuthStatus {
  return {
    installed: true,
    authenticated: whoamiStep.authenticated,
    ...(whoamiStep.inconclusive ? { inconclusive: true as const } : {}),
    version: versionStep.version,
    tokenPath: deriveTokenPath(env),
  }
}

/** Auth authority is `kiro-cli whoami --format json` alone, never an OS credential store or SSO token contents; kiro-cli auto-re-authenticates, so stale expiry is not an auth verdict and `tokenPath` is only an optional refresh source.
 * Synchronous and never throws; shares a 5s memo with async probes, with separate bounded memos for nonempty overrides.
 * @since 3.4.0 `options.env` */
export function verifyAuth(options?: Pick<VerifyAuthOptions, "env">): AuthStatus {
  return verifyWorkspaceAuth(undefined, options?.env)
}

/** `verifyAuth()` for a client, whose workspace must not supply the probed kiro-cli either. */
export function verifyWorkspaceAuth(workspace?: string, overrides: Record<string, string> = {}): AuthStatus {
  if (workspace !== undefined || Object.keys(overrides).length) {
    const env = { ...overrides }
    const entry = envMemo(env, workspace)
    if (entry.value && Date.now() < entry.expiresAt) return entry.value
    entry.value = probeAuth(env, workspace)
    entry.expiresAt = Date.now() + AUTH_CACHE_TTL_MS
    return entry.value
  }
  if (authCache && Date.now() < authCache.expiresAt) {
    return authCache.value // fresh; reuse without re-spawning
  }
  const value = probeAuth()
  authCache = { value, expiresAt: Date.now() + AUTH_CACHE_TTL_MS }
  return value
}

/** Ask about the login of a client's running process. With an API key whoami is slow and never reports a logout, so it is not asked. */
export function verifyStartedAuth(client: object, workspace: string, env?: Record<string, string>): AuthStatus | undefined {
  if (startedApiKey(client)) return
  // A key that the host set after the start would hide the login.
  return verifyWorkspaceAuth(workspace, effectiveApiKey(env) ? { ...env, KIRO_API_KEY: "" } : env)
}

// One in-flight async probe at a time. A caller polling every few seconds can
// easily outpace a probe that takes up to ~20s worst-case (2 spawns x 10s), so
// concurrent verifyAuthAsync() callers coalesce onto the same promise instead
// of stacking kiro-cli spawns.
let inflightProbe: Promise<AuthStatus> | null = null

/** Nonblocking verifyAuth; never rejects, coalesces probes and re-memos even after cache reset. @since 3.1.0
 * @since 3.3.0 `options.fresh` bypasses a warm memo, not an in-flight probe; the result is shared with sync probes.
 * @since 3.4.0 `options.env` uses separate bounded memos. */
export async function verifyAuthAsync(options?: VerifyAuthOptions): Promise<AuthStatus> {
  if (options?.env && Object.keys(options.env).length) {
    const env = { ...options.env }
    const entry = envMemo(env)
    if (!options.fresh && entry.value && Date.now() < entry.expiresAt) return entry.value
    if (entry.inflight) return entry.inflight
    entry.inflight = probeAuthAsync(env).then(value => {
      entry.value = value
      entry.expiresAt = Date.now() + AUTH_CACHE_TTL_MS
      return value
    }).finally(() => { entry.inflight = undefined })
    return entry.inflight
  }
  if (!options?.fresh && authCache && Date.now() < authCache.expiresAt) return authCache.value
  if (inflightProbe) return inflightProbe
  inflightProbe = (async () => {
    try {
      const value = await probeAuthAsync()
      authCache = { value, expiresAt: Date.now() + AUTH_CACHE_TTL_MS }
      return value
    } finally {
      inflightProbe = null
    }
  })()
  return inflightProbe
}

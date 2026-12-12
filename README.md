# kiro-acp-ai-provider

[Kiro](https://kiro.dev) provider for the [Vercel AI SDK](https://sdk.vercel.ai/) that uses `kiro-cli` via the [Agent Client Protocol (ACP)](https://docs.kiro.dev/acp). Implements `LanguageModelV3` with streaming and tool calling.

## Install

```bash
npm install kiro-acp-ai-provider @ai-sdk/provider
```

> **Note**: Your application also needs the `ai` package (Vercel AI SDK). Install it separately if you haven't already:
> ```bash
> npm install ai
> ```

## Prerequisites

- **Node.js 20+** (enforced via `engines.node`) or **Bun**
- **kiro-cli** installed and authenticated:
  ```bash
  kiro-cli login
  ```
- **Kiro subscription** (Pro, Pro+, Pro Max, or Power)

## Quick Start

```typescript
import { createKiroAcp } from "kiro-acp-ai-provider"
import { streamText } from "ai"

const kiro = createKiroAcp({ cwd: process.cwd() })

const result = streamText({
  model: kiro("claude-sonnet-4.6"),
  prompt: "Write a hello world function in TypeScript",
})

for await (const text of result.textStream) {
  process.stdout.write(text)
}

await kiro.shutdown()
```

## How it works

```
Your App → AI SDK → kiro-acp-ai-provider → kiro-cli (ACP) → AWS Models
                          ↕ IPC (HTTP)
                    MCP Bridge (per-session)
```

The provider translates AI SDK calls into ACP messages sent to a `kiro-cli` subprocess over JSON-RPC stdio. Tool calls are relayed through an MCP bridge back to your application via IPC. The bridge does **not** execute tools, your application does.

The default engine is pinned with `kiro-cli acp --agent-engine v2`, independently of the client name. An older CLI is retried once without the flag only when it rejects that argument before initialization.

## Configuration

```typescript
const kiro = createKiroAcp({
  cwd: "/path/to/project",        // Working directory (default: process.cwd())
  engine: "v2",                  // ACP engine: "v2" (default) or "v3"
  model: "claude-sonnet-4.6",     // Default model ID
  agent: "my-agent",              // Custom agent name; required for host tools
  trustAllTools: true,            // v2 only; ignored on v3
  agentPrompt: "You are a ...",   // Custom system prompt
  contextWindow: 200_000,         // Max context window in tokens (v2 default: 1_000_000)
  contextWindows: {               // Per-model context windows keyed by model ID;
    "claude-sonnet-4.6": 200_000, // takes precedence over contextWindow for that model
  },
  effort: "high",                 // Reasoning effort for every model from this provider
  efforts: {                      // Per-model reasoning effort keyed by model ID;
    "claude-sonnet-4.6": "low",   // takes precedence over effort for that model
  },
  mcpTimeout: 45,                 // Time limit for one tool call, in minutes (default: 45)
  stall: {                        // Stall watchdog (see Stall detection below)
    afterMs: 10_000,              // Silence threshold in ms (default: 10_000; 0 disables)
    live: "reasoning",            // "reasoning" (default) shows a live notice while stalled; "off" shows nothing
  },
  sessionId: "previous-id",       // Resume an existing session
  env: { MY_VAR: "value" },       // Extra env vars for kiro-cli
  clientInfo: { name: "my-app", version: "1.0.0" },
  onPermission: ({ options }) => {
    const allow = options.find(o => o.kind === "allow_once")
    const optionId = allow?.optionId ?? allow?.id
    return { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } }
  },
})
```

Calls to the session's own recorded bridge are approved with an offered `allow_once` option before any `onPermission` handler is called, or cancelled if that option isn't offered; custom handlers do not see these requests. Other permission requests go to `onPermission` when provided. On v3, handlers may reject or cancel those requests, but cannot authorize tools outside the session's own bridge. Without `onPermission`, those requests select `reject_once` when an `agent` is set or the engine is v3; agentless v2 clients select `allow_once` instead. A missing option cancels the request. `trustAllTools` does not change this permission handling.

### Engine

`engine` defaults to `"v2"`. To use v3, install **kiro-cli 3.10+** and opt in:

```typescript
const kiro = createKiroAcp({
  cwd: process.cwd(),
  agent: "my-agent",
  engine: "v3",
})

const models = await listModels({ cwd: process.cwd(), engine: "v3" })
```

On v3:

- The generated agent is selected as a session mode. New sessions must confirm it. Missing or edited profiles are rewritten, and saved or resident sessions must confirm the current agent before prompting. Failed confirmation blocks prompting.
- Model and effort settings use session config options. `listModels()` reads the model catalogue and advertised effort levels from one session without switching models.
- Input tokens stay unknown until `contextWindow`/`contextWindows` supplies a window or a runtime breakdown reports a full-capacity total. Rounded category percentages are not used to guess it. Context usage includes the response, so estimated output is subtracted from the input estimate. Output remains estimated, and the cache split is unknown.
- Unusable saved sessions, held sessions and explicit restore mismatches can start a new session with conversation replay. Mode-confirmation and connection failures propagate unchanged. A foreign mode is never used for a prompt.
- A second prompt on a busy session is rejected locally, without cancelling the running turn. Steering and cancellation keep their existing requests.
- `trustAllTools` is ignored. Every bridge call goes through the permission check. Approval requires an offered `accept` or `allow_once` ID with a compatible one-time kind; rejection uses `reject` or `reject_once`. Unknown IDs are cancelled, even if labelled one-time. Persistent approvals are not selected.
- Compaction uses the session compaction method. Reset and `clear` open a new session and close the old one. `executeCommand(sessionId, "clear")` returns the replacement ID in `result.data.sessionId`; the SDK rebinds the conversation and drops its replay prefix. Use the new ID for later direct commands.

## Session Management

### Subagent Process Isolation

When the provider receives an `x-parent-session-id` header (indicating a subagent/child session), it spawns a **separate kiro-cli process** for that session. This prevents tool definitions from leaking between parent and child sessions. Isolated processes are stopped 3 minutes after their last response stream finishes or is cancelled, or after the tool time limit plus one minute while a turn waits for tool results. A stream left unread for 3 minutes starts the cleanup countdown, but an active reader waiting for model output does not.

Each distinct child host session id in `x-opencode-session-id` gets its own process, even when children share a parent affinity.

Identity-bearing continuations stay with their host or affinity. A unique anonymous tool-call ID can resume its turn without a digest. When several turns claim the same ID, the normalized-prefix digest must identify exactly one; ambiguous matches are refused.

### Cancelling a turn

Call `kiro.cancelTurn({ sessionId })` with the OpenCode session id sent in `x-opencode-session-id`, not the Kiro id from `getSessionId()`. It returns `true` when a local cancel was issued, or `false` if there is no open or held turn for that id.

This cancels held tool calls and asks Kiro to stop that turn. Other sessions, including the parent or child of that session, are left alone. With the same session affinity, the next request starts a new prompt on the same Kiro session.

### Session Reset (Revert / Fork)

The exported `interceptSessionAffinity` helper resets affinity when the first normalized non-system message differs from its stored fingerprint.

The `x-session-reset: true` header clears the persisted session and creates a fresh kiro session. Since ACP doesn't support native fork/truncate, both created and reset sessions replay earlier assistant/tool conversation history as `<context>` in message order, including earlier user messages (images and files as placeholders). The trailing user-message group after the last assistant/tool turn stays the query, with current-query images sent natively and multiple query messages separated by `---`. When joining mid-turn with no trailing user group, the last user message stays in its original place before the replies it produced, and the fresh session is asked to continue rather than start the task over. User-only prompts send all user messages without replay, with images sent natively. Successfully loaded sessions remain incremental unless explicitly reset. This enables revert-to-message and fork operations in consumers like [opencode](https://opencode.ai).

### Mid-run messages

Text-only messages sent while tools run go into the same turn, including in subagents. Confirmed messages are not sent again. If steering is unavailable or a message is not used before the turn ends, it goes with the next prompt. Messages with images or files also wait for the next prompt, unless a tool-image follow-up is already needed. Images are attached; other files use a file-type placeholder.

### MCP Timeout

`mcpTimeout` is the longest a single tool call may run, in minutes (default: 45). The provider waits that long for the host's result and keeps Kiro waiting too. A call that runs longer ends with a tool error naming the limit, and its later result is ignored.

### Stall detection

When the model backend is overloaded, `kiro-cli` retries silently and the stream can go quiet for a long time with no indication of what is happening. The `stall` setting turns that silence into a visible signal:

```typescript
const kiro = createKiroAcp({
  stall: {
    afterMs: 10_000,    // default; a turn counts as stalled after 10s without output
    live: "reasoning",  // default; set to "off" to keep the transcript clean
  },
})
```

- **`afterMs`** (default `10_000`): how long `kiro-cli` may stay silent during a turn before it counts as stalled. The timer starts when the prompt (or a batch of tool results) is sent, resets on every update from `kiro-cli`, and is cleared when the turn finishes, errors, or hands tool calls back to your application. `0` turns stall detection off entirely: no live notice and no `status` field in the provider metadata described below.
- **`live`** (default `"reasoning"`): with `"reasoning"`, the provider streams a small reasoning fragment (separate from the model's own reasoning) while the turn is stalled. It opens with a notice that no output has arrived for the configured time — neutral ("still waiting for output"), unless kiro-cli's log has already produced a reason during this silence window. The "may be overloaded and kiro-cli is retrying" wording appears only when that reason is overload-class (e.g. `ModelOverloaded`); other reasons are quoted plainly ("kiro-cli logged Io"). The notice stays quiet while the silence continues, adding a line only when such a reason arrives, and closes with a line reporting how long the stall lasted: `output resumed after Ns` once real output arrives, or `turn ended after Ns without further output` if the turn ends first. When the kiro-cli log hint described below yields a short reason, the closing line ends with it in parentheses, for example `output resumed after 24s (ModelOverloaded)`. With `"off"`, nothing is streamed; the stall is only recorded in the metadata described next.

Whenever a turn stalled (regardless of `live`), the turn's final `text-end` or `reasoning-end` part carries `providerMetadata.kiro.status` next to the credits:

```typescript
providerMetadata.kiro.status = {
  stalledMs: number, // total time the turn spent stalled, in ms
  hint?: string,     // most recent ERROR line from kiro-cli's own chat log during this turn
  reason?: string,   // short reason from the full log line, e.g. "ModelOverloaded" (since 3.3.0)
}
```

`hint` is best-effort: on v2 it is read from `kiro-log/kiro-chat.log` under `$XDG_RUNTIME_DIR` on Linux when that path is absolute, otherwise in the OS temp directory. On v3 it is read from the process's `kiro.log` in the directory advertised during initialization. Only ERROR records from the current turn qualify. Hints are ANSI-stripped and truncated to about 160 characters, and omitted when the log is missing or unreadable. Log files are only read; hint lookup never blocks or fails the stream.

Stall hints use bounded, shared in-flight log reads. Unix-like platforms require no-follow/nonblocking file-open support; Windows checks for a regular, non-symlink path before a read-only open. Both paths require a regular file descriptor, and different callers keep their own timestamp bounds.

`reason` is derived by `stallReason` from the full ANSI-stripped, whitespace-collapsed kiro-cli ERROR log line before `hint` is truncated. It prefers the `kind:` value (`kind: ModelOverloadedError`), otherwise the first error-kind-like word (`ConverseStreamError`), and drops a trailing `Error`, giving `ModelOverloaded` and `ConverseStream`. It is omitted when no qualifying log line is available or no reason can be derived. `stallReason` is also exported for your own use, but calling `stallReason(hint)` on the displayed, truncated hint may return a different reason or `undefined`. The same captured reason is used in the closing line of the live notice; inside the notice text itself, only a reason captured during the current silence window is used, so a stale error from earlier in the turn cannot narrate a fresh stall.

Separately from stalls, every `finish` part reports the provider's own wall-clock measurement of the turn:

```typescript
providerMetadata.kiro.turnWallMs // ms from sending the prompt until finish, always present
providerMetadata.kiro.turnDurationMs // kiro-cli's own figure, passed through unchanged (null when not reported)
```

When `kiro-cli` reports no session metadata for a turn, the `kiro` object on `finish` contains `turnWallMs` only.

## Provider Methods

```typescript
const model = kiro("claude-sonnet-4.6")     // Create a LanguageModelV3
const model = kiro.languageModel("claude-sonnet-4.6")  // Same thing

await kiro.shutdown()                        // Stop kiro-cli process
kiro.getClient()                             // Get underlying ACPClient
kiro.getSessionId()                          // Get session ID for persistence
await kiro.injectContext(summary)            // Rehydrate session context
kiro.getTotalCredits()                       // Total credits consumed
kiro.cancelTurn({ sessionId })               // Cancel one OpenCode session's open or held turn
```

## Utilities

On v3, `await kiro.getClient().executeCommand(sessionId, "clear")` opens a replacement session, closes the old session/bridge and returns its new ID in `result.data.sessionId`. The SDK rebinds the conversation, configured session override and tools file to the replacement, without replaying cleared history on the next prompt. Callers must use the new ID for later direct commands. v2 keeps its native clear behavior and session ID.

Standalone functions that don't require a running provider:

```typescript
import { verifyAuth, verifyAuthAsync, listModels, getQuota } from "kiro-acp-ai-provider"

// Check if kiro-cli is installed and authenticated
const status = verifyAuth()
// { installed: true, authenticated: true, version: "1.2.3", tokenPath: "..." }

// Same check without blocking the event loop
const asyncStatus = await verifyAuthAsync()

// Skip the short-lived memo and probe kiro-cli again (since 3.3.0)
const freshStatus = await verifyAuthAsync({ fresh: true })

// Discover exact runtime model IDs and their effort options
const models = await listModels({ cwd: process.cwd() })

// Get the latest retained-session credit snapshot
const quota = await getQuota({ client: kiro.getClient() })
```

`getQuota().sessionCredits` sums the latest credit reports for sessions retained by that client. On v3 those are cumulative session snapshots; on v2 they are the latest reported turn values. It is not an account balance or lifetime total: closing sessions or stopping the client removes their reports. The public field name remains unchanged.

`verifyAuth()` determines authentication solely from `kiro-cli whoami`, which abstracts the per-OS credential store. The on-disk SSO token file and its expiry are not consulted for the auth decision, so a stale token file never misreports a logged-in user. The returned `tokenPath` is provided only as an optional refresh hint for consumers.

`verifyAuthAsync()` runs the same probe and returns the same `AuthStatus`, but the two `kiro-cli` invocations (`--version` and `whoami`) run without blocking the event loop. Prefer it anywhere a stalled event loop would be visible, such as an interactive host, a login poll, or a server request handler; `verifyAuth()` remains available for callers that need a synchronous answer. Both functions share one short-TTL result cache and the same per-command timeouts, so mixing them is safe, and concurrent `verifyAuthAsync()` calls coalesce onto a single in-flight probe. `verifyAuthAsync()` never rejects: a missing `kiro-cli` resolves to `{ installed: false, authenticated: false }`, and a failing or timed-out `whoami` resolves to `authenticated: false`.

`verifyAuthAsync({ fresh: true })` (since 3.3.0) skips a warm memo and runs a new probe, for callers that need to notice a logout that happened after the memo was filled. A probe already in flight is joined rather than duplicated, and the result replaces the shared memo, so a following default call on either path reads it. Without options the behavior is unchanged.

Both probes accept `{ env: { HOME: "..." } }` overrides. Nonempty overrides use a bounded per-environment cache with the same five-second TTL; matching async probes coalesce, and sync probes share their cached result. Empty overrides use the default memo. Only `verifyAuthAsync` accepts `fresh`.

`AuthStatus.inconclusive` (since 3.3.0, always `true` when present) tells you that `authenticated: false` is a default rather than evidence: kiro-cli is installed, but the `whoami` probe timed out or could not be spawned at all (an error such as `ENOENT` or `EACCES` with no exit status). It is absent whenever kiro-cli answered, including a non-zero exit that still printed output, and on every `installed: false` result. Consumers that act on a logout (for example by removing stored credentials) should ignore inconclusive results and probe again later. The `--version` step is unaffected: a timeout there still means `installed: true` and `whoami` decides, and any other failure still means `installed: false`.

## Models

Available models depend on the current Kiro runtime and subscription. `listModels()`
starts a temporary ACP client, returns runtime model IDs exactly as received, and
always stops the client. On v2 it checks each model serially by switching to that
exact ID and requesting its effort options, then best-effort restores the original
model. On v3 it reads model and effort metadata from one session without switching.

Every `ModelWithEfforts` owns a `runtimeEfforts` array. It contains validated opaque
values in runtime order, or `[]` when switching or option discovery is unavailable,
invalid, incomplete, or unsupported. `baselineEffort` is the active value on v2 or
the advertised default on v3, and is present only when it belongs to that model's
`runtimeEfforts`. Raw model fields cannot spoof either effort field; other model
metadata is preserved on v2.

## Reasoning effort

Reasoning effort values are opaque strings discovered at runtime. Pass a nonempty
value returned by `listModels()` unchanged through `providerOptions`, keyed by the
provider id `kiro`:

```typescript
const [runtimeModel] = await listModels({ cwd: process.cwd() })
const effort = runtimeModel?.runtimeEfforts[0]

if (runtimeModel && effort) {
  const result = streamText({
    model: kiro(runtimeModel.modelId),
    prompt: "Explain the tradeoffs",
    providerOptions: { kiro: { reasoningEffort: effort } },
  })
}
```

The same option works on `generateText`. You can explicitly configure a discovered
value at the provider level, in the per-model `efforts` map, or in a model override;
a nonempty per-request value wins. If neither the request nor configuration supplies
a nonempty effort, the SDK sends no effort command. Rejected values and effort-command
failures remain fail-soft and do not change the turn result.

## Tools

Tools work through the standard AI SDK contract. The provider includes an MCP bridge that reads tool definitions from a JSON file and relays calls to your application via IPC. Pass custom tools through the AI SDK as usual; the provider handles the MCP bridge plumbing.

Both engines send `tools/list_changed` only when tool definitions change. Rewriting a tools file with unchanged definitions does not send another notification.

Both engines use content-hash names for extracted bridges and verify the file hash before reuse. The resolved extraction directory and bridge file must belong to the current user and not be other-writable; group-write is allowed for the user's primary group. Ancestors are not checked, and data-directory symlinks are followed. Windows skips POSIX ownership and mode checks.

Windows log hints require matching nonzero file identities on both engines.

Both engines reject late session replies after shutdown rather than registering them.

Both engines unregister only a stream's own tool handler, so late cleanup cannot remove a newer stream's lane.

Host function tools require an `agent`, for example `createKiroAcp({ agent: "my-agent" })`; toolless calls and provider-defined tools do not.

### Large v3 tool results

The v3 bridge adds a session-local `read_tool_result_*` tool. Text results longer than **20,000 characters** are returned in pages of at most 20,000 characters, plus a navigation footer containing the result ID and the next 1-based page number. The model calls the named reader with `{ "id": "...", "page": 2 }` to continue; non-text content remains alongside the first page. v2 keeps its existing tool-result behavior.

Storage is bounded to 500,000 characters per result, 8 results and 2,000,000 characters in total per bridge. Excess result text is discarded with a truncation notice; the oldest stored results are evicted when a cache limit is reached. These character limits count JavaScript UTF-16 units, with page boundaries preserving surrogate pairs.

Result IDs expire 5 minutes after storage, when the turn's generation changes, or on capacity eviction. Expired entries are removed on access, and unknown or expired IDs return an error. Pages cannot be carried into the next generation.

## Image Support

The provider supports images in two paths:

### User-attached images

Images pasted in chat are sent as `ContentBlock[]` with the prompt via ACP's `session/prompt`. This is the native path: kiro-cli handles image optimization and the model sees them directly.

### Tool-returned images

When a tool (e.g., a file read tool) returns an image, the provider uses a follow-up prompt approach:

1. The tool result is sent via IPC as text-only (so the MCP bridge flow completes)
2. The first model response is aborted
3. A follow-up `session/prompt` is sent with the images as `ContentBlock[]`, restating the tool calls' text results and asking the model to continue the task instead of starting over

This is necessary because kiro-cli's MCP tool result path doesn't reliably handle large images; sending them through the user-message path (`session/prompt`) ensures proper image processing.

> **Note**: The follow-up approach adds a small latency overhead (~1-2s) for tool results that contain images. Text-only tool results are unaffected.

## Known Limitations

- **System prompt**: Kiro's own base context is always present and can't be replaced. The host's system prompt is sent in `<system_instructions>` tags on the first prompt of a kiro session, and again only when it changes, after kiro compacts or clears the session, after kiro-cli restarts, after a cancelled or failed send, or on every prompt once context usage reaches 70%. If kiro compacts during a long tool loop below 70% usage, the instructions can be missing for the rest of that turn and are sent again with the next prompt.
- **Limited per-turn options**: Temperature and similar sampling parameters are controlled by kiro-cli. Reasoning effort is the exception (see Reasoning effort)
- **Estimated token counts**: Input tokens estimated from context usage %, output from character count
- **Process model**: One kiro-cli per provider instance (subagent sessions get their own isolated process); concurrent sessions use lane routing
- **Revert-to-message**: Requires the consumer to signal session reset via `x-session-reset` header as Kiro ACP doesn't support Checkpointing.
- **No ACP session/fork**: Kiro ACP doesn't support native fork/truncate, so reverts replay the conversation history as context text
- **Reasoning**: Kiro always streams reasoning and it cannot be disabled. Effort is configurable per model (see Reasoning effort)
- **Tool-returned images**: Uses a follow-up prompt approach which adds ~1-2s latency and an extra synthetic message in kiro-cli's session history

## Errors

Host function tools without an `agent` raise a `KiroACPError` with `data.reason === KIRO_TOOLS_REQUIRE_AGENT_REASON` (`"tools-require-agent"`, exported from `kiro-acp-ai-provider`); set `agent` in `createKiroAcp` before retrying.

When kiro-cli returns a JSON-RPC `-32603` internal error and `kiro-cli whoami` reports you are logged out, the provider raises an actionable error asking you to re-authenticate with `kiro-cli login` (run `kiro-cli doctor` to help diagnose). Recent kiro-cli stderr is appended to the message to aid diagnosis.

Logged-out errors carry a stable marker (since 3.3.0) so you can match on it instead of on the message text: `data.reason === KIRO_NOT_LOGGED_IN_REASON` (`"not-logged-in"`). It is attached when an `initialize`, `session/new` or `session/prompt` reply has code `-32000` and a recognized not-logged-in phrase, when `initialize` or `session/new` times out while `whoami` reports logged out, or when `whoami` corroborates the `-32603` error described above. Already-marked stream errors retain their code and data and show `Not logged in. Run 'kiro-cli login' to authenticate.` The timeout and `-32603` probes keep the generic error without a marker if the result is inconclusive, kiro-cli is missing, or `whoami` reports logged in.

Handle streaming errors with `onError` and consume the stream; `streamText` returns a result object, not a promise for the completed response:

```typescript
import { streamText } from "ai"
import { isKiroNotLoggedInError } from "kiro-acp-ai-provider"

const result = streamText({
  model: kiro("claude-sonnet-4.6"),
  prompt,
  onError({ error }) {
    if (isKiroNotLoggedInError(error)) {
      console.error("Run kiro-cli login before retrying.")
    } else {
      console.error(error)
    }
  },
})

await result.consumeStream()
```

`isKiroNotLoggedInError(value)` checks `value.data.reason` first, then falls back to the provider's own not-logged-in phrases on a string or on any `{ message }` value. The fallback matters when a host re-wraps errors as plain `Error` objects, which keeps the message but drops `data`. It never throws and returns `false` for anything else, including timeouts and other `-32603` failures.

## License

[MIT](./LICENSE) © Nacho F. Lizaur

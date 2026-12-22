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

**Bridge security:** The bridge comes only from the package: the SDK's adjacent `mcp-bridge.mjs` if its bytes equal the embedded copy, otherwise that copy. Extracted copies go to a verified private directory, with a temporary fallback. For those copies, the `node` launcher—Node.js or Bun acting as `node`—checks the size and SHA-256 of the bytes it reads, then runs exactly those bytes. Bridge MCP entries clear `NODE_OPTIONS`, `NODE_PATH`, `NODE_REPL_EXTERNAL_MODULE` and `BUN_OPTIONS`. Windows extraction checks links, file type and content, but not ownership or DACLs.

## Prerequisites

- **Node.js 20+** (enforced via `engines.node`) or **Bun**
- **kiro-cli** installed and authenticated:
  ```bash
  kiro-cli login
  ```
- **Kiro subscription** (Pro, Pro+, Pro Max, or Power)

The SDK checks at startup whether your kiro-cli can run the default engine (see Engines).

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

## Engines

**v3 is the default.** It starts Kiro with `--agent-engine v3 --workspace-trust untrusted` from a fresh private, empty directory. Sessions use an empty private directory keyed by the workspace; host tools and the bridge still use your workspace. The SDK sends the agent inline on every new session and load; it writes no agent file or `.bak` in the workspace.

On v3 and on v2 with an `agent`, Kiro does not load the workspace Kiro configuration (steering, skills, agents, `mcp.json`, hooks). Project instructions come from the host; for OpenCode, that means `AGENTS.md` and its `instructions` setting. This is context isolation, not a promise of zero filesystem reads: Kiro can still inspect workspace files for validation.

Each bridge call asks for permission. The SDK answers only for that ready session's exact bridge, using an offered one-time option; it never selects an always-allow option. Built-in tools are denied.

v2 is Kiro's previous engine and no longer receives new features. The SDK keeps it as a fallback for kiro-cli installations that cannot run v3.

To choose the v2 path with a private profile:

```typescript
const kiro = createKiroAcp({ cwd: process.cwd(), agent: "my-agent", engine: "v2" })
```

With no engine option, an unsupported v3 startup falls back to v2 with one warning per process naming the cause. Causes include rejected engine/trust flags, missing strict-load or close support, an ignored inline agent, and an unexpected reply shape. Spawn errors, crashes, login failures and timeouts are not treated as proof of incompatibility. Checks are prompt-free and cached by CLI identity. A conversation keeps its selected engine for that process.

`engine: "v3"` forces v3 and refuses with the named cause instead of falling back; the error has `data.reason === "v3-unsupported"`. A CLI that rejects the `v2` engine value also fails clearly (`"v2-unsupported"`); the SDK does not retry without the flag. Only an older CLI that rejects the engine flag itself gets the legacy flagless retry. If both engines are unsupported, one error (`"engines-unavailable"`) names both causes, also in `data.v3Cause` and `data.v2Cause`.

Default mode accepts inline-agent failure notifications during its startup probe as fallback evidence; use `engine: "v3"` when a downgrade is not acceptable.

A mapping from another engine is never loaded; the history is replayed in a new session instead. Old untagged mappings count as v2.

Untrusted ACP launch was added in kiro-cli 3.9.0, but v3 also needs inline agents, strict session load and session close. The startup check, not that version number alone, decides support. The live checks last ran with 3.13.0 on macOS. The inline-agent interface can change after a CLI update; rerun the live checks before relying on a new build.

Read the main client's selected engine after startup with `kiro.getClient().getEngineStatus()`: it reports `engine`, `selection`, `ready`, and an optional `fallbackReason`. Readiness here is not permission to use an unconfirmed session.

### v2 isolation

With an `agent`, v2 uses a fresh read-only private profile outside the workspace and sets `KIRO_AGENT_CONFIG_DIR`. The SDK checks that profile at startup and before it opens, loads or prompts a session. The SDK also reads the agent names (the filename of each `.json` and, if it is a readable regular file, its `name` field) in the workspace's `.kiro/agents` and in `~/.kiro/agents`, only to check that no mode Kiro lists comes from them. Process, profile and session cwd stay outside the workspace unless it contains every possible location, as `/` does. If a check fails while Kiro runs, or Kiro leaves the profile, the SDK ends the process and the request fails with a `KiroACPConnectionError` whose `reason` is `agent-isolation`. An explicit `sessionId` that fails this way is replaced instead. Windows checks links, types, bytes and read-only files, but does not audit ownership or DACLs.

Configured v2 also excludes global agent definitions. The SDK does not change your Kiro settings. Agentless **v2** chat keeps Kiro-native behavior and uses the workspace as its process and session directory. Use `engine: "v2"` for Kiro-native agentless behavior; the v3 default denies built-in tools even without an agent. Model discovery uses private process and session directories on both engines.

With an `agent`, on macOS and Linux, v2 startup removes from the workspace's `.kiro/agents` only profiles that earlier SDK versions generated there, older than seven days and not in use; when the workspace is home, that directory is `~/.kiro/agents`. The provider writes nothing new there.

## Configuration

```typescript
const kiro = createKiroAcp({
  cwd: "/path/to/project",        // Working directory (default: process.cwd())
  model: "claude-sonnet-4.6",     // Default model ID
  engine: "v3",                   // Optional: force v3; omit to allow automatic fallback
  agent: "my-agent",              // Agent identity; required for host function tools
  agentPrompt: "You are a ...",   // Custom system prompt
  contextWindow: 200_000,         // Known window; without one, v3 uses the window Kiro reports, if any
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

On v3, only the ready session's exact bridge can be approved with an offered `allow_once`. `onPermission` may narrow that choice by rejecting it, but cannot authorize another server, a built-in tool or an always option. On v2, own-bridge calls use the SDK's offered one-time choice before the custom handler. Other v2 requests use `onPermission` when supplied; without it they reject with an agent, or allow once for agentless v2. Missing options or a throwing handler cancel the request.

`trustAllTools` is ignored on v3, with one warning per process, and on configured-agent v2. It only adds Kiro's `--trust-all-tools` flag to agentless v2. It cannot widen the SDK's permission choices.

## Session Management

### Resuming a session

A conversation sent with `x-session-affinity` is resumed automatically within 24 hours of its last use, if the engine and `agent` (or none) are those it was saved with. Otherwise its history is replayed in a new session.

An explicit `sessionId` works on both engines and takes precedence over a saved conversation, unless that conversation has already replaced it. If it does not load under the SDK's agent, or Kiro no longer knows it, the history is replayed in a new session, which is used from then on, and the caller gets no error. v3 does this for every failed load; v2 reports other load errors.

Subagents, and toolless calls with an affinity such as title generation, do not use the explicit session. A request sent beside an open turn of the same session gets its own temporary session.

### Subagent Process Isolation

When the provider receives an `x-parent-session-id` header (indicating a subagent/child session), it spawns a **separate kiro-cli process** for that session. This prevents tool definitions from leaking between parent and child sessions. Isolated processes are stopped 3 minutes after their last response stream finishes or is cancelled, or after the tool time limit plus one minute while a turn waits for tool results. A stream left unread for 3 minutes starts the cleanup countdown, but an active reader waiting for model output does not.

Each distinct child host session id in `x-opencode-session-id` gets its own process, even when children share a parent affinity.

### Cancelling a turn

Call `kiro.cancelTurn({ sessionId })` with the OpenCode session id sent in `x-opencode-session-id`, not the Kiro id from `getSessionId()`. It returns `true` when a local cancel was issued, or `false` if there is no open or held turn for that id.

This cancels held bridge calls and asks Kiro to stop that turn. Other sessions, including the parent or child of that session, are left alone. Late results are not sent to the old session. The next message in that conversation waits up to five seconds for Kiro to end the cancelled prompt and then continues in the same session; if Kiro does not end it in time, the history is replayed in a new session.

Hosts may subscribe before starting tool work with `kiro.onToolCallCancelled?.(callId => { /* stop matching host work */ })`. The method is optional in the type, so the unsubscribe function it returns can be `undefined`. Both engines report the ids of cancelled calls that were still unfinished. The host must bind that notification to its own tool cancellation; notification alone does not prove a running host tool stopped.

### Session Reset (Revert / Fork)

The exported `interceptSessionAffinity` helper resets affinity when the first normalized non-system message differs from its stored fingerprint.

The `x-session-reset: true` header starts a new session for the conversation. The SDK implements revert/fork by replay rather than calling native fork/truncate APIs. Replay is bounded after escaping and framing: oldest history goes first, cuts are marked, and retained tool calls stay with their results. The budget is four characters per token of the configured context window, or of the window Kiro reported; with a known window, history gets at most half of it, and attached images or text outside ASCII can leave it less. Without one, the limit is 262,144 characters. System instructions and the current query are never cut: if they do not fit, the request is refused with `data.reason === "replay-protected-content-too-large"`. If the shortened history still does not fit, the reason is `"replay-window-too-small"`. In both cases nothing is sent.

Earlier messages are sent as `<context>` in order; images/files in history use placeholders. Current-query images are attached natively. Healthy sessions continue without replay, and idle ones are loaded again after kiro-cli stops or crashes. A v3 session that becomes unusable, or was still answering when kiro-cli stopped or crashed, is replaced by a new one with the history replayed.

Without `x-opencode-session-id` or `x-session-affinity`, tool results resume the waiting turn only when the history is the one the session saw, possibly with older messages dropped or older tool output cleared or shortened. A history with an edited message or a summary is replayed in a new session. The waiting turn is then cancelled if it is the only one whose pending calls match; otherwise it keeps waiting.

### Compact and clear

`await kiro.getClient().executeCommand(sessionId, "compact")` uses native session compaction on v3; v2 forwards Kiro's own command. The SDK sends its instructions again after Kiro reports that compaction completed; a successful reply alone does not cause that. Compaction can cost credits. On v3, compact is refused while a prompt is running (the error has no `data.reason`) and while other tool work is pending (`data.reason === "session-busy"`).

On v3, `executeCommand(sessionId, "clear")` requires an idle session. A running prompt, pending bridge call or another clear is refused locally with `data.reason === "session-busy"`. Clear also works after invalidation: it returns an **empty** confirmed replacement in `result.data.sessionId`, closes the old session, and moves its saved conversations to the new one. No history is replayed by clear, and pre-clear history is excluded from later recovery. Use the returned id for later direct commands. If a saved conversation cannot be updated, the result is `success: false`, and its `message` names the conversations that stay on the old session. On v2, clear is Kiro's own command and the SDK creates no replacement. Explicit `closeSession` rejects a running prompt with `data.reason === "session-closed"`.

Both engines unregister only a stream's own tool handler, so late cleanup cannot remove a newer stream's lane.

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

`hint` is best-effort and bounded to about 160 characters. v3 reads the initialized process's advertised JSONL `kiro.log`; without an absolute advertised path it omits the hint. v2 reads `kiro-log/kiro-chat.log` under an absolute Linux `$XDG_RUNTIME_DIR`, or the OS temp directory. Missing/unreadable logs omit the hint. Reads are asynchronous and do not fail the stream.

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

await kiro.shutdown()                        // Stop kiro-cli; up to 10 s on v3, 30 s if it hangs
kiro.getClient()                             // Get underlying ACPClient
kiro.getSessionId()                          // Get session ID for persistence
await kiro.injectContext(summary)            // Rehydrate session context
kiro.getTotalCredits()                       // Accumulated reported credits for the last model
kiro.cancelTurn({ sessionId })               // Cancel one OpenCode session's open or held turn
```

## Utilities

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

// Get per-session credit usage
const quota = await getQuota({ client: kiro.getClient() })
```

`verifyAuth()` determines authentication solely from `kiro-cli whoami`, which abstracts the per-OS credential store. The on-disk SSO token file and its expiry are not consulted for the auth decision, so a stale token file never misreports a logged-in user. The returned `tokenPath` is provided only as an optional refresh hint for consumers.

`verifyAuthAsync()` runs the same probe and returns the same `AuthStatus`, but the two `kiro-cli` invocations (`--version` and `whoami`) run without blocking the event loop. Prefer it anywhere a stalled event loop would be visible, such as an interactive host, a login poll, or a server request handler; `verifyAuth()` remains available for callers that need a synchronous answer. Both functions share one short-TTL result cache and the same per-command timeouts, so mixing them is safe, and concurrent `verifyAuthAsync()` calls coalesce onto a single in-flight probe. `verifyAuthAsync()` never rejects: a missing `kiro-cli` resolves to `{ installed: false, authenticated: false }`, and a failing or timed-out `whoami` resolves to `authenticated: false`.

`verifyAuthAsync({ fresh: true })` (since 3.3.0) skips a warm memo and runs a new probe, for callers that need to notice a logout that happened after the memo was filled. A probe already in flight is joined rather than duplicated, and the result replaces the shared memo, so a following default call on either path reads it. Without options the behavior is unchanged.

Both probes accept `{ env: { HOME: "..." } }` overrides. Nonempty overrides use a bounded per-environment cache with the same five-second TTL; matching async probes coalesce, and sync probes share their cached result. Empty overrides use the default memo. Only `verifyAuthAsync` accepts `fresh`.

`AuthStatus.inconclusive` (since 3.3.0, always `true` when present) tells you that `authenticated: false` is a default rather than evidence: kiro-cli is installed, but the `whoami` probe timed out or could not be spawned at all (an error such as `ENOENT` or `EACCES` with no exit status). It is absent whenever kiro-cli answered, including a non-zero exit that still printed output, and on every `installed: false` result. Consumers that act on a logout (for example by removing stored credentials) should ignore inconclusive results and probe again later. The `--version` step is unaffected: a timeout there still means `installed: true` and `whoami` decides, and any other failure still means `installed: false`.

## Models

Available models depend on the current Kiro runtime and subscription. `listModels()`
starts a temporary private client, returns exact runtime IDs and always stops it.
v3 reads model/effort config options without switching through every model. v2
queries each model's effort options and best-effort restores the original model.

Use an id that `listModels()` returns. v3 refuses any other id before the prompt with
`data.reason === "unknown-model"`. If Kiro's model list is not ready in time, the reason is
`"model-options-unavailable"`; on v3 only, a selection that Kiro does not confirm gives
`"model-not-confirmed"`. v2 checks the id only when Kiro sends a list, with the same
`"unknown-model"` reason; without a list, the id goes to Kiro unchecked.

Every `ModelWithEfforts` owns a `runtimeEfforts` array. It contains validated opaque
values in runtime order, or `[]` when switching or option discovery is unavailable,
invalid, incomplete, or unsupported. `baselineEffort` is present only when the same
validated runtime response identifies one active value that belongs to that model's
`runtimeEfforts`. Raw model fields cannot spoof either effort field; other model
metadata is preserved.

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
failures remain optional. Session-safety failures instead stop use of that session.

## Tools

Tools work through the standard AI SDK contract. The provider includes an MCP bridge that reads tool definitions from a JSON file and relays calls to your application via IPC. Pass custom tools through the AI SDK as usual; the provider handles the MCP bridge plumbing.

Host function tools require an `agent`, for example `createKiroAcp({ agent: "my-agent" })`; toolless calls and provider-defined tools do not.

On both engines, a tool result of type `error-text`, `error-json` or `execution-denied` reaches Kiro as a tool error, not as a successful result with the error inside.

### Large v3 tool results

Text over 20,000 characters is paged by a bridge-local `read_tool_result_*` tool. The first page is returned with its opaque id; read later pages through that tool, not a file path. Each page has up to 20,000 characters plus a navigation footer.

Storage is bounded to 500,000 characters per result, 2,000,000 characters in total and 8 results per bridge. Extra text is discarded with a marker. Pages expire 5 minutes after storage, or when the bridge generation changes; when storage is full, the oldest results are dropped first, even within those 5 minutes. IDs belong only to that bridge and turn; unknown/expired IDs fail. v2 results are not paged; one over 10 MiB is not delivered, and Kiro gets a tool error.

### Credits and token estimates

v3 uses turn completion for per-turn credits, session usage for retained-session quota snapshots, and context usage for the context percentage. Text-end, reasoning-end and finish may mirror the **same** turn total; deduplicate per assistant message instead of adding the copies. `getQuota` is not an account balance or a lifetime total. Until Kiro first reports a v3 session's usage, that session counts as 0 credits. Isolated toolless clients report their own finish metadata; the main client's totals do not aggregate them.

Output tokens are estimated from character count. v3 input stays unknown unless a configured window or a full-capacity runtime total is known; rounded category shares are not used to guess a window. Estimated output is subtracted from that context total, not counted twice. Known input is also reported in `noCache`; the cache split remains unknown. v2 keeps its 1M fallback estimate.

## Image Support

The provider supports images in two paths:

### User-attached images

Images pasted in chat are sent as `ContentBlock[]` with the prompt via ACP's `session/prompt`. This is the native path: kiro-cli handles image optimization and the model sees them directly.

### Tool-returned images

When a tool (e.g., a file read tool) returns an image, the provider uses a follow-up prompt approach:

1. All results of that step are sent to Kiro as text only, errors as errors
2. The first model response is aborted
3. A follow-up `session/prompt` is sent with the images as `ContentBlock[]`, restating the tool calls' text results, with failed calls marked, and asking the model to continue the task instead of starting over

This is necessary because kiro-cli's MCP tool result path doesn't reliably handle large images; sending them through the user-message path (`session/prompt`) ensures proper image processing.

> **Note**: Image transfer adds another prompt and may add latency. Text-only results use the normal bridge path.

## Known Limitations

- **System prompt**: Kiro's own base context is always present and can't be replaced. The host's system prompt is sent in `<system_instructions>` tags on the first prompt of a kiro session, and again only when it changes, after kiro reports that it compacted or cleared the session, after kiro-cli restarts, after a cancelled or failed send, or on every prompt once context usage reaches 70%. If kiro compacts during a long tool loop below 70% usage, the instructions can be missing for the rest of that turn and are sent again with the next prompt.
- **Limited per-turn options**: Temperature and similar sampling parameters are controlled by kiro-cli. Reasoning effort is the exception (see Reasoning effort)
- **Estimated token counts**: Not billing counts; v3 needs a known window to estimate input.
- **Process model**: A main client, a separate client for isolated toolless flows, and separate child clients as needed. Concurrent sessions use owned lanes.
- **Size limits**: One message from Kiro can be up to 8 MiB on either engine. A larger one ends that client's kiro-cli process and every session running on it; requests that are not recovered by replay fail with a `KiroACPConnectionError` whose `reason` is `acp-frame-too-large`. A stream with more than 16 MiB of unread output or 256 MiB of unread tool payloads is cancelled with `data.reason === "stream-output-overflow"`.
- **Revert-to-message**: The host signals reset with `x-session-reset`; this SDK uses bounded replay rather than native fork/truncate.
- **Reasoning**: Depends on the model. The SDK forwards reasoning when Kiro emits it; effort values come from the runtime.
- **Tool-returned images**: Use an extra prompt and a synthetic continuation in Kiro's history.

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

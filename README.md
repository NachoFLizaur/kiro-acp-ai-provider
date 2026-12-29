# kiro-acp-ai-provider

[Kiro](https://kiro.dev) provider for the [Vercel AI SDK](https://sdk.vercel.ai/) that uses `kiro-cli` via the [Agent Client Protocol (ACP)](https://docs.kiro.dev/acp). Implements `LanguageModelV3` with streaming and tool calling, and works with AI SDK 6 and 7.

## Install

```bash
npm install kiro-acp-ai-provider @ai-sdk/provider
```

> **Note**: Your application also needs the `ai` package (Vercel AI SDK). Install it separately:
> ```bash
> npm install ai
> ```

**Bridge security:** The MCP bridge comes only from this package, and extracted copies are checked before they run. See [SECURITY.md](./SECURITY.md).

## Prerequisites

- **Node.js 20+** (enforced via `engines.node`) or **Bun**; AI SDK 7 itself needs Node.js 22 or later
- **kiro-cli** in a directory that `PATH` lists by its absolute path (skipped: relative entries, the workspace, the host's current directory, and their `node_modules/.bin` folders), and authenticated, or with an [API key](#api-key):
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

## API key

Instead of a login, kiro-cli accepts an API key in `KIRO_API_KEY`. Kiro [documents it](https://kiro.dev/docs/cli/headless/) for non-interactive use, such as CI. It needs a paid plan, and in a managed subscription an administrator may have to allow keys first.

Set the variable for your app, or pass it with `env`, which wins; an empty value means no key. `listModels()` takes the same `env`:

```typescript
const env = { KIRO_API_KEY: key }
const kiro = createKiroAcp({ cwd: process.cwd(), env })
const models = await listModels({ cwd: process.cwd(), env })
```

In GitHub Actions, for example:

```yaml
- run: curl -fsSL https://cli.kiro.dev/install | bash
- run: echo "$HOME/.local/bin" >> "$GITHUB_PATH"
- run: node review.mjs
  env:
    KIRO_API_KEY: ${{ secrets.KIRO_API_KEY }}
```

- A stored login wins over the key. Run `kiro-cli logout` to use the key.
- `kiro-cli whoami` does not check a key, so `verifyAuth()` and `verifyAuthAsync()` cannot tell whether it works. With `{ env: { KIRO_API_KEY: "" } }` they report the stored login alone. After errors and timeouts, the SDK does not ask `whoami` if kiro-cli was started with a key.
- If Kiro sends no model list and its log says that it rejected the key, `listModels()` and requests fail with `data.reason === "api-key-rejected"`. A key that stops working in an open session gives Kiro's own error.
- The SDK empties the variable for its bridge, which with a key gets the host's own `HOME` and `XDG_DATA_HOME` if `env` changes them, and masks the key in errors, stall hints, `onExtension` data and its debug file. Kiro's own child processes can inherit it.

## How it works

```
Your App → AI SDK → kiro-acp-ai-provider → kiro-cli (ACP) → AWS Models
                          ↕ IPC (HTTP)
                    MCP Bridge (per-session)
```

The provider translates AI SDK calls into ACP messages sent to a `kiro-cli` subprocess over JSON-RPC stdio. Tool calls are relayed through an MCP bridge via IPC. The bridge does **not** execute tools, your application does.

## Engines

**v3 is the default.** It starts Kiro with `--agent-engine v3 --workspace-trust untrusted` from a fresh private, empty directory. Sessions use an empty private directory keyed by the workspace; host tools and the bridge still use your workspace. The SDK sends the agent inline and writes no agent file or `.bak` in the workspace.

On v3 and on v2 with an `agent`, Kiro does not load the workspace Kiro configuration (steering, skills, agents, `mcp.json`, hooks). Project instructions come from the host; for OpenCode, that means `AGENTS.md` and its `instructions` setting. This is context isolation, not a promise of zero filesystem reads: Kiro can still inspect workspace files for validation.

On v3, built-in tools are denied and each bridge call asks for permission. The SDK answers only for that ready session's exact bridge, using an offered one-time option. Without an `agent`, a fallback to v2 allows built-in tools once per request, unless `onPermission` decides otherwise.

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

After startup, `kiro.getClient().getEngineStatus()` reports the main client's `engine`, `selection`, `ready`, and an optional `fallbackReason`.

### v2 isolation

With an `agent`, v2 uses a fresh read-only private profile outside the workspace and sets `KIRO_AGENT_CONFIG_DIR`. The SDK checks that profile at startup and before it opens, loads or prompts a session. The SDK also reads the agent names (the filename of each `.json` and, if it is a readable regular file, its `name` field) in the workspace's `.kiro/agents` and in `~/.kiro/agents`, only to check that no mode Kiro lists comes from them. Process, profile and session cwd stay outside the workspace unless it contains every possible location, as `/` does. If a check fails while Kiro runs, or Kiro leaves the profile, the SDK ends the process and the request fails with a `KiroACPConnectionError` whose `reason` is `agent-isolation`. An explicit `sessionId` that fails this way is replaced instead.

Configured v2 also excludes global agent definitions. The SDK does not change your Kiro settings. Agentless **v2** chat keeps Kiro-native behavior and uses the workspace as its process and session directory. Model discovery uses private process and session directories on both engines.

With an `agent`, on macOS and Linux, v2 startup removes from the workspace's `.kiro/agents` only profiles that earlier SDK versions generated there, older than seven days and not in use; when the workspace is home, that directory is `~/.kiro/agents`. The provider writes nothing new there.

## Configuration

```typescript
const kiro = createKiroAcp({
  cwd: "/path/to/project",        // Working directory (default: process.cwd())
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
    afterMs: 300_000,             // Unexplained silence in ms (default: 300_000; 0 disables)
    live: "reasoning",            // "reasoning" (default) shows a live notice while stalled; "off" shows nothing
  },
  sessionId: "previous-id",       // Resume an existing session
  env: { MY_VAR: "value" },       // Extra env vars for kiro-cli
  clientInfo: { name: "my-app", version: "1.0.0" },
  onPermission: ({ options }) => {
    const allow = options.find(o => (o.kind ?? o.optionId ?? o.id) === "allow_once")
    const optionId = allow?.optionId ?? allow?.id
    return { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } }
  },
})
```

On v3, only the ready session's exact bridge can be approved with an offered `allow_once`. `onPermission` may narrow that choice by rejecting it, but cannot authorize another server, a built-in tool or an always option. On v2, own-bridge calls use the SDK's offered one-time choice before the custom handler. Other v2 requests use `onPermission` when supplied; without it they reject with an agent, or allow once for agentless v2. Missing options or a throwing handler cancel the request.

`trustAllTools` is ignored on v3, with one warning per process, and on configured-agent v2. It only adds Kiro's `--trust-all-tools` flag to agentless v2. It cannot widen the SDK's permission choices.

## Session Management

### Resuming a session

A conversation sent with `x-session-affinity` is resumed automatically within 24 hours of its last use, if the engine and `agent` (or none) are those it was saved with. Otherwise its history is replayed in a new session. Records are stored under `XDG_DATA_HOME`; a relative value is ignored.

An explicit `sessionId` works on both engines and takes precedence over a saved conversation, unless that conversation has already replaced it. If it does not load under the SDK's agent, or Kiro no longer knows it, the history is replayed in a new session, which is used from then on, also after a restart, and the caller gets no error. v3 does this for every failed load; v2 reports other load errors.

Subagents, forks, and toolless calls with an affinity such as title generation, do not use the explicit session. A fork is a request with the affinity of another conversation and its own `x-opencode-session-id`: its history is replayed once in a session of its own, which it then keeps.

A request sent during an open turn of the same session, such as a summary or a revert, gets its own temporary session, and the turn goes on unless the conversation then continues from the rewritten history. A compacted history takes the conversation over at once, or after the turn if it brings the results of the open tool calls.

You can switch a conversation to another provider's model and back: messages Kiro has not seen are sent as context with your next message, and very long gaps are shortened.

### Subagent Process Isolation

When the provider receives an `x-parent-session-id` header (a subagent/child session), it spawns a **separate kiro-cli process**, so tool definitions cannot leak between parent and child. Isolated processes are stopped 3 minutes after their last response stream finishes or is cancelled, or after the tool time limit plus one minute while a turn waits for tool results. A stream left unread for 3 minutes starts the cleanup countdown, but an active reader waiting for model output does not.

Each distinct child host session id in `x-opencode-session-id` gets its own process, even when children share a parent affinity.

### Cancelling a turn

Call `kiro.cancelTurn({ sessionId })` with the OpenCode session id sent in `x-opencode-session-id`, not the Kiro id from `getSessionId()`. It returns `true` when a local cancel was issued, or `false` if nothing is open or held for that id.

This cancels held bridge calls and asks Kiro to stop that turn and every other request of that session with tools, such as a summary. A request that has not reached Kiro yet is not sent. Other sessions, including the parent, child or fork of that session, are left alone. Late results are not sent to the old session. With `x-session-affinity` or a `sessionId`, the next message waits up to five seconds for Kiro to end the cancelled prompt and then continues in the same session. Without either, or if Kiro takes longer, the history is replayed in a new session.

Hosts may subscribe before starting tool work with `kiro.onToolCallCancelled?.(callId => { /* stop matching host work */ })`. The method is optional in the type, so the unsubscribe function it returns can be `undefined`. Both engines report the ids of cancelled calls that were still unfinished. The host must bind that notification to its own tool cancellation; notification alone does not prove a running host tool stopped.

### Deleting a conversation

Call `await kiro.deleteConversation?.({ sessionId })` when the user deletes a chat, with the same id as for `cancelTurn`. The SDK deletes the Kiro sessions it created for exactly that chat in any workspace, and its own records of it. Subagents and forks are chats of their own. Host session ids must be unique per data directory. The method is optional in the type and never rejects. `true` means that nothing is left, or that what is left was noted and is tried again; `false` that a session could not be noted or read.

Never deleted are sessions from before this version, those of requests without `x-opencode-session-id` or without an affinity, and any session that was passed as `sessionId`. A session that something else uses is kept for a later attempt. A cancelled turn gets up to five seconds to end.

The later attempt comes after the first answer of the main client's next start in that workspace. That client starts only for requests with tools, so an app that never sends tools gets no later attempt. v2 sessions of the running kiro-cli go only then, and so do v3 sessions that another process, another provider or a recent subagent has open. No `kiro-cli acp` is started for a deletion, but v2 runs `kiro-cli chat --delete-session` once per session. v3 needs a kiro-cli that offers `session/delete`.

On v3, the sessions of titles and of requests beside a running turn are deleted after use. Those of other requests without tools, such as an ordinary summary, stay until the chat is deleted.

### Session Reset (Revert / Fork)

The exported `interceptSessionAffinity` helper resets affinity when the first normalized non-system message differs from its stored fingerprint.

The `x-session-reset: true` header starts a new session for the conversation. The SDK implements revert/fork by replay rather than calling native fork/truncate APIs. Replay is bounded after escaping and framing: oldest history goes first, cuts are marked, and retained tool calls stay with their results. The budget is four characters per token of the configured context window, or of the window Kiro reported; with a known window, history gets at most half of it, and attached images, PDFs or text outside ASCII can leave it less. Without one, the limit is 262,144 characters. System instructions and the current query are never cut: if they do not fit, the request is refused with `data.reason === "replay-protected-content-too-large"`. If the shortened history still does not fit, the reason is `"replay-window-too-small"`. In both cases nothing is sent.

Earlier messages are sent as `<context>` in order; images, PDFs and other files in history use placeholders. Images of the current query, and PDFs of all user messages since the last finished answer, are attached natively. Healthy sessions continue without replay, and idle ones are loaded again after kiro-cli stops or crashes. A v3 session that becomes unusable, or was still answering when kiro-cli crashed or its client was stopped, is replaced by a new one with the history replayed; `shutdown()` keeps it.

Without `x-opencode-session-id` or `x-session-affinity`, tool results resume the waiting turn only when the history is the one the session saw, possibly with older messages dropped or older tool output cleared or shortened. A history with an edited message or a summary is replayed in a new session. The waiting turn is then cancelled if it is the only one whose pending calls match; otherwise it keeps waiting.

### Compact and clear

`await kiro.getClient().executeCommand(sessionId, "compact")` uses native session compaction on v3; v2 forwards Kiro's own command. The SDK sends its instructions again after Kiro reports that compaction completed; a successful reply alone does not cause that. Compaction can cost credits. On v3, compact is refused while a prompt is running (the error has no `data.reason`) and while other tool work is pending (`data.reason === "session-busy"`).

On v3, `executeCommand(sessionId, "clear")` requires an idle session. A running prompt, pending bridge call or another clear is refused locally with `data.reason === "session-busy"`. Clear also works after invalidation: it returns an **empty** confirmed replacement in `result.data.sessionId`, closes the old session, and moves its saved conversations to the new one. No history is replayed by clear. With an affinity, later replays leave out the history from before it; otherwise the host must drop that history itself. Use the returned id for later direct commands. If a saved conversation cannot be updated, or a saved record from the last 24 hours cannot be read, the result is `success: false`, and its `message` names what was not cleared. On v2, clear is Kiro's own command and the SDK creates no replacement. Explicit `closeSession` rejects a running prompt with `data.reason === "session-closed"`.

Both engines unregister only a stream's own tool handler, so late cleanup cannot remove a newer stream's lane.

### Mid-run messages

Text-only messages sent while tools run go into the same turn, including in subagents. Confirmed messages are not sent again. If steering is unavailable or a message is not used before the turn ends, it goes with the next prompt. Messages with images or files also wait for the next prompt, unless a follow-up with images or PDFs from tools is already needed. Images and PDFs are attached; other files use a file-type placeholder.

### MCP Timeout

`mcpTimeout` is the longest a single tool call may run, in minutes (default: 45). The provider waits that long for the host's result and keeps Kiro waiting too. A call that runs longer ends with a tool error naming the limit, and its later result is ignored.

### Stall detection

A turn can go quiet because Kiro's request to the model paused, failed or was delayed. Kiro reports such problems itself, and the SDK shows them at once. The timer is only for silence that Kiro does not explain, which is why its default is long:

```typescript
const kiro = createKiroAcp({
  stall: {
    afterMs: 300_000,   // default; unexplained silence counts as a stall after 300s
    live: "reasoning",  // default; set to "off" to keep the transcript clean
  },
})
```

- **`afterMs`** (default `300_000`): how long `kiro-cli` may stay silent without an explanation before the turn counts as stalled. The timer starts when the prompt (or a batch of tool results) is sent, resets on every update from `kiro-cli` except reports of a problem, after which only output resets it, and is cleared when the turn finishes, errors, or hands tool calls back to your application. On v2, while Kiro writes a tool call, the limit is 10 minutes, or `afterMs` if that is longer, and Kiro's pause message shows no notice, but a retry does. v3 does not announce that it writes one, so a call that takes longer than `afterMs` to write still looks silent there. The default leaves time for roughly 100,000 characters; a shorter value can show the notice during a healthy long call on v3. `0` turns stall detection off, including Kiro's reports: no live notice and no `status` metadata.
- **`live`** (default `"reasoning"`): streams a small reasoning fragment, separate from the model's own reasoning, while the turn is stalled. It opens with the problem Kiro reported, in the SDK's words (`Kiro: the request to the model is delayed - Kiro reports high load.`), and adds a line for each different report. If the timer opens it, the notice is neutral ("still waiting for output"). The timer mentions overload only when kiro-cli's log gives an overload reason such as `ModelOverloaded` during this silence, and quotes other reasons plainly ("kiro-cli logged Io"). It closes with `output resumed after Ns`, or `turn ended after Ns without further output`, followed by the reason in parentheses if one is known. With `"off"`, the stall is only recorded in the metadata below.

v3's reports do not name their turn. If several turns of one kiro-cli process wait for the model, or a compaction runs or a session closes beside a turn, no turn shows them and only the timer applies.

A host with a user interface can follow stalls as events and show them itself:

```typescript
const off = kiro.onStall?.(event => {
  if (event.state === "end") return hideStatus(event.id)
  showStatus(event.id, event.sessionId, event.notice) // "start" and "change"
  return true                                         // the host shows it: no notice in the stream
})
```

Each stall sends one `start`, a `change` for every new notice, and one `end` when output resumes, tool calls go to the host, or the turn ends, fails or is cancelled. All its events have the same `id`, and `sessionId` if the request sent `x-opencode-session-id`. `notice` is the text of the live notice; while Kiro reports no problem, it is sent again with the new seconds each time another `afterMs` passes. `since` is the time of the last activity before the stall, in epoch milliseconds.

If a listener answers `start` with `true` or a promise of it, the stream gets no notice of that stall and the model's own text is not split. If the turn then ends without any output of its own, an empty reasoning part carries the metadata below, unless `live` is `"off"`. While a promise is pending the notice waits. If the stall ends first, it is written then, before the output that follows, and a later answer changes nothing. After a cancelled turn the notice is not written; a request aborted before any output still gets the empty part with the metadata, but `cancelTurn` writes none. With any other answer, or without a listener, the stream is the same as before. `live: "off"` sends the events without any notice, and `afterMs: 0` turns both off. A listener that unsubscribes during a stall still gets the rest of it, up to its `end`.

Requests without tools send no events, whether they are plain chats, titles, summaries or subagents; their notice stays in the stream. The only exception is a request without `x-session-affinity` and `x-parent-session-id` that resumes the configured `sessionId`.

Whenever a turn stalled (regardless of `live`), the turn's final `text-end` or `reasoning-end` part carries `providerMetadata.kiro.status` next to the credits:

```typescript
providerMetadata.kiro.status = {
  stalledMs: number, // total time the turn spent stalled, in ms
  hint?: string,     // most recent ERROR line from kiro-cli's own chat log during this turn
  reason?: string,   // short reason from the full log line, e.g. "ModelOverloaded" (since 3.3.0)
}
```

`hint` is best-effort and bounded to about 160 characters. v3 reads the log file that kiro-cli advertises, if its path is absolute. v2 reads `kiro-log/kiro-chat.log` under an absolute Linux `$XDG_RUNTIME_DIR`, or the OS temp directory. Without a readable log there is no hint.

`reason` comes from the full log line, before `hint` is truncated: the `kind:` value (`kind: ModelOverloadedError`), otherwise the first error-kind-like word (`ConverseStreamError`), without a trailing `Error`. It is omitted when none is found. `stallReason` is also exported for your own use, but `stallReason(hint)` on the truncated hint may return a different reason or `undefined`.

Every `finish` part also reports the turn's wall-clock time:

```typescript
providerMetadata.kiro.turnWallMs // ms from sending the prompt until finish, always present
providerMetadata.kiro.turnDurationMs // kiro-cli's own figure, passed through unchanged (null when not reported)
```

While `kiro-cli` has reported nothing for the session, the `kiro` object on `finish` contains `turnWallMs` only, plus the credits if earlier prompts of the turn reported some. Otherwise all keys are present, and values that are not known are `null`.

## Provider Methods

```typescript
const model = kiro("claude-sonnet-4.6")     // Create a LanguageModelV3
kiro.languageModel("claude-sonnet-4.6")     // Same thing

await kiro.shutdown()                        // Stop kiro-cli for good; about 10 s on v3, 15 s if it hangs
kiro.getClient()                             // Get underlying ACPClient
kiro.getSessionId()                          // Get session ID for persistence
await kiro.injectContext(summary)            // Rehydrate session context
kiro.getTotalCredits()                       // Accumulated reported credits for the last model
kiro.cancelTurn({ sessionId })               // Cancel one OpenCode session's open or held turn
await kiro.deleteConversation?.({ sessionId }) // Delete the Kiro sessions of one deleted OpenCode session
```

`shutdown()` is final: the provider refuses every later or waiting request, so create a new one to continue.

On the client from `getClient()`, `waitForToolsReady()` rejects on v3; use `waitForSessionTools()` there. v3, and v2 with an `agent`, refuse `setMode` to another agent.

## Utilities

These functions need no running provider:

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

`verifyAuth()` determines authentication solely from `kiro-cli whoami`, which abstracts the per-OS credential store. The on-disk SSO token file and its expiry are not consulted for the auth decision, so a stale token file never misreports a logged-in user. `tokenPath` is only an optional refresh hint.

`verifyAuthAsync()` runs the same probe and returns the same `AuthStatus` without blocking the event loop; prefer it in interactive hosts, login polls or request handlers. Both functions share one five-second result cache and the same per-command timeouts, and concurrent `verifyAuthAsync()` calls share one probe. It never rejects: a missing `kiro-cli` resolves to `{ installed: false, authenticated: false }`, and a failing or timed-out `whoami` resolves to `authenticated: false`.

`verifyAuthAsync({ fresh: true })` (since 3.3.0) skips the cache, for callers that need to notice a recent logout. It joins a probe already in flight, and its result replaces the cached one.

Both probes accept `{ env: { HOME: "..." } }` overrides, cached separately for each environment. Only `verifyAuthAsync` accepts `fresh`.

`AuthStatus.inconclusive` (since 3.3.0, always `true` when present) tells you that `authenticated: false` is a default rather than evidence. If you act on a logout, for example by removing stored credentials, ignore such a result and probe again later. There are two cases:

- With `installed: true`, `whoami` timed out or could not be started.
- With `installed: false` (since 4.2.1), `--version` failed although kiro-cli is not missing, for example because it has no execute permission. A timeout of `--version` counts as installed, and `whoami` decides.

## Models

Available models depend on the current Kiro runtime and subscription. `listModels()`
starts a temporary private client and returns exact runtime IDs while it ends in the background.
It tries v3 first unless you pass `engine`, so pass the engine you force for the provider.
v3 reads model/effort config options without switching through every model. v2
queries each model's effort options and best-effort restores the original model.
Since 4.2.1 it accepts `env`, with the same meaning as for the provider.

Use an id that `listModels()` returns. v3 refuses any other id before the prompt with
`data.reason === "unknown-model"`. If Kiro's model list is not ready in time, the reason is
`"model-options-unavailable"`; a selection that Kiro does not confirm gives
`"model-not-confirmed"`. v2 checks the id only when Kiro sends a list, with the same
`"unknown-model"` reason; without a list, Kiro decides.

Every `ModelWithEfforts` has a `runtimeEfforts` array with the effort values in runtime
order, or `[]` when none could be discovered. `baselineEffort` is present only when Kiro
reports one active value that is in that model's `runtimeEfforts`.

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
a nonempty effort, the SDK only takes back a level that an earlier request chose.
Rejected values and effort-command failures remain optional. Session-safety failures
instead stop use of that session.

To take a level back, v3 returns to the default that Kiro lists for the model, and v2
selects the model again. The level stays if v3 lists no default or has not sent the
model's effort options yet, or if Kiro refuses or does not answer; later requests try
again. A level that you set with `client.setEffort()` stays until a request chooses its
own level or, on v2, until the model changes. A new session starts at Kiro's own level.
After your app restarts, the SDK cannot tell who set a level, so it stays until a request
chooses one.

## Tools

Pass tools through the AI SDK as usual. Host function tools require an `agent`, for example `createKiroAcp({ agent: "my-agent" })`; toolless calls and provider-defined tools do not.

On both engines, a tool result of type `error-text`, `error-json` or `execution-denied` reaches Kiro as a tool error.

### Large v3 tool results

Text over 20,000 characters is paged by a bridge-local `read_tool_result_*` tool. The first page is returned with its opaque id; read later pages through that tool, not a file path. Each page has up to 20,000 characters plus a navigation footer.

Storage is bounded to 500,000 characters per result, 2,000,000 characters in total and 8 results per bridge. Extra text is discarded with a marker. Pages expire 5 minutes after storage, or when the bridge generation changes; when storage is full, the oldest results are dropped first, even within those 5 minutes. IDs belong only to that bridge and turn; unknown/expired IDs fail. v2 results are not paged; one over 10 MiB is not delivered, and Kiro gets a tool error.

### Credits and token estimates

v3 uses turn completion for per-turn credits, session usage for retained-session quota snapshots, and context usage for the context percentage. Text-end, reasoning-end and finish may mirror the **same** turn total; deduplicate per assistant message instead of adding the copies. A turn's credits are the sum of all prompts the SDK sent for it, including one it cancelled for a follow-up with images or PDFs and those it repeated in a new session. Missing are requests that Kiro never reported, for example because it crashed, and interrupted or failed turns, which report no credits. Also left out are the earlier credits of a turn that is replayed for a caller without session headers after its history was rewritten, and those of a v2 prompt that ended while its tool was still running. `getQuota` is not an account balance or a lifetime total. Until Kiro first reports a v3 session's usage, that session counts as 0 credits. Isolated toolless clients report their own finish metadata; the main client's totals do not aggregate them.

Output tokens are estimated from character count. v3 input stays unknown unless a configured window or a full-capacity runtime total is known; rounded category shares are not used to guess a window. Estimated output is subtracted from that context total, not counted twice. Known input is also reported in `noCache`; the cache split remains unknown. v2 keeps its 1M fallback estimate.

## Structured output

Object, array, choice and JSON outputs of the AI SDK work, also together with host tools, images and PDFs:

```typescript
import { generateText, Output } from "ai"
import { z } from "zod"

const { output } = await generateText({
  model: kiro("claude-sonnet-4.6"),
  output: Output.object({
    schema: z.object({ name: z.string(), ingredients: z.array(z.string()) }),
  }),
  prompt: "Invent a pizza",
})
```

With `streamText`, `partialOutputStream` gives the object while it grows.

- Kiro has no fixed output format, so the schema is an instruction in the prompt and the model can miss it. The AI SDK then throws a `NoObjectGeneratedError`: catch it or try again.
- The SDK removes a code fence and text around an object or array, but never changes values. In other text, an array counts only on its own lines. A single string, number, boolean or `null` must stand alone, with or without a fence. If the SDK cannot tell which JSON is the answer, it leaves the text as it is.
- Partial objects come only when the answer begins with JSON. In a code fence or after other text, the object comes at the end.
- The instruction stays readable in Kiro's session, marked as valid for that message only.

## Image Support

The provider supports images in two paths:

### User-attached images

Images pasted in chat are sent as `ContentBlock[]` with the prompt via ACP's `session/prompt`. This is the native path: kiro-cli handles image optimization and the model sees them directly.

### Tool-returned images

When a tool (e.g., a file read tool) returns an image, the provider uses a follow-up prompt approach:

1. All results of that step are sent to Kiro as text only, errors as errors
2. The first model response is aborted
3. A follow-up `session/prompt` is sent with the images as `ContentBlock[]`, restating the tool calls' text results, with failed calls marked, and asking the model to continue the task instead of starting over

kiro-cli's MCP tool result path doesn't reliably handle large images; the user-message path (`session/prompt`) does.

> **Note**: This adds another prompt, a synthetic continuation in Kiro's history and some latency. Text-only results use the normal bridge path.

## PDF Support

On v3, PDFs in user messages and tool results go to Kiro as documents, and Kiro reads them itself. PDFs from tools use the same follow-up prompt as images. The data can be bytes, base64 or a data URL. The SDK does not fetch links, and it does not send other document types.

`auto` and these models read PDFs in our tests with kiro-cli 3.13.0:

- Claude: Fable 5.1 and 5.2, Haiku 4.5 and 5.5, Opus 4.5 to 4.8, 5 and 5.5, Sonnet 4.5, 4.6, 5 and 5.5
- GPT-5.6 Luna, Sol and Terra, GPT-6 Luna, GPT-6.2 Astra, and Grok 4.7

The SDK does not limit PDFs to this list. It only holds them back from `deepseek-3.2`, `minimax-m2.1`, `glm-5` and `qwen3-coder-next`, which see nothing and report no error. If Kiro says that another model cannot read PDFs, the model gets that as text.

### Limits

| Limit | Value |
| --- | --- |
| One PDF | 4.5 MB |
| PDFs in one message | 5 |
| PDFs and images together, per message and per Kiro session | about 19 MB |
| Pages | 100 on `gpt-6-luna` and `claude-haiku-4.5`; `claude-haiku-5.5` read 600; other models not measured |

- If a new PDF, or a new image in a session with PDFs, would exceed the session limit, the conversation continues in a new session with its history as text. PDFs of your messages since the last finished answer go along, and one that does not fit is explained like any other; older ones are named as no longer attached and must be attached or opened again. With an explicit `sessionId` and a request without the messages before the open question, new PDFs are refused instead, because a new session would lose that history.
- Text and tool data do not count towards the limit, so a request can still be too large for Kiro. The error then starts with `Input is too long for the selected model`; compact the conversation or start a new session.
- A PDF stays in the context until compaction. With short pages, one page cost about 1,600 tokens on `claude-haiku-5.5` and 4,500 on `gpt-6-luna`.
- When Kiro compacts by itself, it drops PDFs, even those sent in the same turn, and reports no error. After a compaction, only files sent since then count towards the session limit.

### PDFs that are not delivered

v2 cannot read PDFs. There, and for a PDF that exceeds a limit, is only a link or is not a PDF, the model gets a text with the reason. Your application gets a warning of type `unsupported` with the feature `PDF input`, in `stream-start` and in the `warnings` of a generate result. If the request fails before any output, no warning is sent.

Kiro can also reject a PDF, for example because of a password or too many pages. The SDK then replays the history in a new session without that file, tells the model why, and the turn goes on. The other PDFs of your messages since the last finished answer are sent again, as in every replay. If earlier files may have used up the page limit, the new ones are first tried once more without them. A rejected file is not sent again in that turn. If Kiro then rejects another file, that one is left out too; after five rejections in a row the turn goes on without PDFs. If Kiro named a file, or it was clearly the cause, and the replay without it worked, it also stays out of later turns with that model while the client exists, except with `auto`, which can choose another model.

If a replay without any PDF fails before any output, the error starts with `Session recovery limit exceeded`. If Kiro rejects a PDF after the answer has started, the turn can end with an error; the next message continues in a new session.

## Known Limitations

- **System prompt**: Kiro's own base context is always present and can't be replaced. The host's system prompt is sent in `<system_instructions>` tags on the first prompt of a kiro session, and again only when it changes, after kiro reports that it compacted or cleared the session, after kiro-cli restarts, after a cancelled or failed send, or on every prompt once context usage reaches 70%. If kiro compacts during a long tool loop below 70% usage, the instructions can be missing for the rest of that turn and are sent again with the next prompt.
- **Limited per-turn options**: Temperature and similar sampling parameters are controlled by kiro-cli. Reasoning effort is the exception (see Reasoning effort). An output format is only an instruction to the model (see [Structured output](#structured-output))
- **Undone answers**: If you undo an answer from Kiro and send the same message to another provider's model, Kiro doesn't notice when you switch back and still relies on its own earlier answer.
- **Estimated token counts**: Not billing counts; v3 needs a known window to estimate input.
- **Process model**: A main client, a separate client for isolated toolless flows, and separate child clients as needed.
- **Size limits**: One message from Kiro can be up to 8 MiB on either engine. A larger one ends that client's kiro-cli process and every session running on it; requests that are not recovered by replay fail with a `KiroACPConnectionError` whose `reason` is `acp-frame-too-large`. A stream with more than 16 MiB of unread output or 256 MiB of unread tool payloads is cancelled with `data.reason === "stream-output-overflow"`. Pending tool calls can hold 64 MiB of arguments per session and 256 MiB per client; a call beyond that gets a tool error. A turn can have 4,096 unfinished tool calls announced, with 64 MiB of arguments in total and 10 MiB for one call.
- **Reasoning**: Depends on the model. The SDK forwards reasoning when Kiro emits it; effort values come from the runtime.

## Errors

Host function tools without an `agent` raise a `KiroACPError` with `data.reason === KIRO_TOOLS_REQUIRE_AGENT_REASON` (`"tools-require-agent"`, exported from `kiro-acp-ai-provider`); set `agent` in `createKiroAcp` before retrying.

When kiro-cli returns a JSON-RPC `-32603` internal error and `kiro-cli whoami` reports you are logged out, the provider raises an actionable error asking you to re-authenticate with `kiro-cli login` (run `kiro-cli doctor` to help diagnose). Recent kiro-cli stderr is appended to the message to aid diagnosis.

Logged-out errors carry a stable marker (since 3.3.0) so you can match on it instead of on the message text: `data.reason === KIRO_NOT_LOGGED_IN_REASON` (`"not-logged-in"`). It is attached when an `initialize`, `session/new` or `session/prompt` reply has code `-32000` and a recognized not-logged-in phrase, when `initialize` or `session/new` times out while `whoami` reports logged out, or when `whoami` corroborates the `-32603` error described above. Already-marked stream errors retain their code and data and show `Not logged in. Run 'kiro-cli login' to authenticate.` The timeout and `-32603` probes keep the generic error without a marker if the result is inconclusive, kiro-cli is missing, or `whoami` reports logged in.

Other `data.reason` values:

- `"agent-mode-not-confirmed/<cause>"`: a v3 session failed a safety check; `<cause>` names it.
- `"session-cleared"`: the session was cleared during the request.
- `"session-recovery-exhausted"`: the replacement session asked for permission for a tool that is not from the bridge, or the replay without rejected PDFs failed too (see [PDF Support](#pdf-support)).
- `"prompt-cancel-timeout"`: Kiro did not stop within five seconds for a follow-up with images or PDFs from tools.
- `"tool-announcement-overflow"`, `"invalid-tool-announcement"`: Kiro announced more tool calls than the size limits allow, or a malformed one.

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

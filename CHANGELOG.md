# Changelog

All notable changes to `kiro-acp-ai-provider` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
the project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

This file was introduced after 3.1.0 was published; the 3.1.0 entry below is
retroactive and earlier releases are recorded by their git tags only.

## [4.2.2] - 2026-12-29

### Added

- Structured output: `Output.object`, `array`, `choice` and `json` of the AI SDK work on both
  engines, also with tools and images, and with PDFs on v3. The schema is an instruction to
  the model, so catch `NoObjectGeneratedError`.
- `deleteConversation({ sessionId })` deletes the Kiro sessions that were created for a
  conversation. A session stays if something else may still use it.

### Changed

- On v3, temporary sessions, such as those for titles, are deleted after use. They stayed on
  disk before.
- The README says that the provider works with AI SDK 6 and 7. The tests run with 7 too.

## [4.2.1] - 2026-12-28

### Added

- Kiro API keys: `listModels()` accepts `env`, as `createKiroAcp()` does, and the README
  explains `KIRO_API_KEY`.
- If Kiro's log says that it rejected the key, `listModels()` and requests without a model
  list fail with `data.reason === "api-key-rejected"`.

### Changed

- With an API key, errors and start timeouts no longer wait for `kiro-cli whoami`, which
  can't tell whether a key works.
- With an API key, v3 gets 8 seconds instead of 2 to send its model list. Cancelling a
  request ends that wait.
- On v2, `listModels()` fails with `data.reason === "model-options-unavailable"` if Kiro
  sends no model list.

### Security

- The MCP bridge no longer gets `KIRO_API_KEY`, and the key is masked in errors, stall
  hints, extension events and the debug file.

### Fixed

- `verifyAuth()` and `verifyAuthAsync()` report `inconclusive` if kiro-cli exists but
  can't be run.
- A reasoning effort set for one request (`providerOptions`, `effort` or `efforts`) no longer
  stays when a later request in the same session chooses none. That happened on v2 with the
  same model since 3.0.0, and on v3 also after a model change since 4.0.0.

## [4.2.0] - 2026-12-26

### Added

- `provider.onStall(listener)` reports the start, the changes and the end of a stall. A
  listener that answers `true` shows the stall itself, and the stream then has no notice.
  Without a listener nothing changes.

### Fixed

- A turn's credits include every prompt the SDK sent for it, such as one it cancelled to
  pass on an image or a PDF from a tool. The total was too low before.
- If v2 reports no credits for a turn, it no longer shows those of the turn before.
- After a tool returns an image or a PDF, `kiro.status` also counts the stall time from
  before it.

## [4.1.0] - 2026-12-25

### Added

- PDFs in user messages and tool results go to Kiro on v3. If one can't be sent, the
  model gets the reason as text and the caller a warning. Limits: 4.5 MB per PDF, 5 per
  message, and about 19 MB of PDFs and images per message and per session.
- If Kiro rejects a PDF, the turn goes on in a new session without it.
- The stall notice appears as soon as Kiro reports a pause, a retry or a delay
  (NachoFLizaur/opencode-kiro#9).

### Changed

- `stall.afterMs` is 300 seconds by default instead of 10, and only covers silence that
  Kiro doesn't explain. While v2 writes a tool call it's at least 10 minutes.
- The exported type `ContentBlock` also allows `type: "resource"`.

### Fixed

- The stall notice no longer appears while Kiro writes a long tool call. On v3 that holds
  for calls of up to 300 seconds.
- A v3 crash during an answer no longer sends the prompt again when a stall notice was
  shown.
- A tool result that contains only a file no longer reaches the model as base64 text.
- A very large `stall.afterMs` no longer shows the notice at once.

## [4.0.1] - 2026-12-23

### Fixed

- v3 starts even if Kiro needs more than 5 seconds to close the session of the start-up
  check, for example on a busy machine. The start used to fail with `Request timed out
  after 5000ms: session/close`, although the check had passed.

## [4.0.0] - 2026-12-23

### Added

- Kiro's v3 engine, now the default (see Changed). `engine: "v2"` or `"v3"` forces
  one, also in `listModels()`. `getEngineStatus()` on the client says which engine
  runs and why it fell back.
- On v3: credits and context usage, compact and clear through `executeCommand()`,
  and long text results in pages, up to 500,000 characters.
- `provider.cancelTurn({ sessionId })` cancels a conversation's Kiro turn, also
  while a tool runs. `provider.onToolCallCancelled()` reports the unfinished tool
  calls that were cancelled. Forks and subagents go on.
- Text messages sent while a tool runs reach Kiro in the same turn. They used to
  get lost (#13).
- `verifyAuth()` and `verifyAuthAsync()` accept `env`.

### Changed

- **v3 is the default engine.** If the installed kiro-cli can't run it, the SDK
  falls back to v2 with one warning. `engine: "v3"` fails with the cause instead.
  v2 no longer gets new features from Kiro.
- **Without an `agent`, Kiro's own tools are denied on v3**, and `trustAllTools`
  has no effect. Set `engine: "v2"` to keep the old behaviour. After a fallback
  to v2 they're allowed once per request, unless `onPermission` decides otherwise.
- **Kiro no longer loads the workspace's Kiro configuration** (steering, skills,
  agents, `mcp.json`, hooks) on v3, and on v2 with an `agent`. Project
  instructions come from the host. For OpenCode that is `AGENTS.md` and its
  `instructions` setting. The SDK no longer writes to `.kiro/agents`. v2 with an
  `agent` removes old generated files there on macOS and Linux.
- **`provider.shutdown()` is final.** Later requests are refused, so create a new
  provider to go on. Every call waits until all of its kiro-cli processes have
  stopped, including those of subagents. On v3 it takes about 10 seconds, or 15 if
  one hangs.
- **`doGenerate` rejects when its prompt failed or was cancelled**, instead of
  returning an empty or partial answer. Errors in a stream keep their Kiro class,
  `code` and `data`. A tool's error reaches Kiro as an error, not as a successful
  result.
- Host tools without an `agent` are refused (`KIRO_TOOLS_REQUIRE_AGENT_REASON`).
- Without `onPermission`, the SDK no longer picks "always allow". It allows its
  own tools once per call and refuses the rest, or allows it once on v2 without
  an `agent`. On v3 `onPermission` can only refuse.
- `mcpTimeout` is the one time limit for a tool call, 45 minutes by default
  instead of 30. The SDK no longer writes it to your Kiro settings. To remove the
  old value: `kiro-cli settings --delete mcp.noInteractiveTimeout`.
- A model id that Kiro doesn't list or refuses is an error. v2 used to go on with
  another model. The `model` provider setting is deprecated, because it never had
  an effect.
- Conversations saved by an earlier version are replayed once in a new session
  on v3, and on v2 with an `agent`. A relative `XDG_DATA_HOME` is ignored.
- kiro-cli is looked up only in absolute `PATH` entries, without the workspace,
  the host's current directory and their `node_modules/.bin` folders.
- A message from Kiro over 8 MiB, or more than 16 MiB of unread output, ends the
  request with an error.
- On v3 the input tokens are unknown without a configured or reported context
  window.
- For direct users of the client and the types: on v3 use `waitForSessionTools()`
  instead of `waitForToolsReady()`, and take the new session id from the result
  of clear. Clear and `setEffort()` can return `success: false`. `agentInfo` is
  optional. `KiroACPProvider` and `IPCServer` have new required methods.
  `createIPCServer()` waits 45 minutes for a result instead of 5.

### Fixed

- When a conversation goes to another provider's model and comes back, Kiro is
  told what was said meanwhile, also about messages it had refused or never
  received.
- A message sent right after an interrupt no longer runs beside the cancelled
  prompt.
- A summary that OpenCode writes while a turn runs, or a side question like `/btw`,
  no longer cancels or takes over that turn.
- A fork gets its own Kiro session and leaves its source alone.
- After a compaction, the summary reaches Kiro.
- Credits on v2 cover every request of a turn, not only the first (#22).
- Conversations running at the same time no longer end up in each other's Kiro
  session, and a title request no longer takes over the saved one.
- A conversation keeps its Kiro session when the host restarts. If Kiro can't load
  it anymore, the new one gets the history.
- Replayed history includes tool calls and results, and is cut to fit the context
  window, or to 262,144 characters if that is unknown.
- When a prompt ends with several user messages, all of them reach Kiro.
- An explicit `sessionId` also works without `x-session-affinity`, and is replaced
  with a replay when Kiro no longer knows it.
- An error in `onPermission`, `onUpdate` or `onExtension`, or a kiro-cli that dies
  while the SDK writes to it, ended the host process or left the request without
  an answer. The host now keeps running. A request that is open when kiro-cli dies
  no longer waits forever.
- A new session waits for its own tools before the first prompt.
- Images that OpenCode sends after a tool result reach Kiro, and the model then
  continues its task instead of starting over.
- A subagent's kiro-cli is no longer stopped while its tool is still running.
- `start()` calls at the same time share one process, and `stop()` cancels a
  start.
- The tool bridge comes only from the package. When it wasn't next to the SDK's
  module, the SDK also looked in the workspace.
- Stall notices mention overload only when kiro-cli's log does, and find that log
  on Linux when `XDG_RUNTIME_DIR` is set.

### Thanks

- @WikDra: images from tool results (#21), subagents (#24) and sessions after a restart (#26)
- @nypyp: the quieter stall notice (#15), and work on replay and per-session tools
- @Real-Gecko: waiting for a session's tools (#8) and prompts during an open turn (#12)
- @malte-terodde-ernstings: parallel sessions getting mixed up (#10)

## [3.3.2] - 2026-10-16

### Fixed

- On Windows, kiro-cli no longer opens empty console windows when the host
  process has no console of its own, such as OpenCode 2's background service (the
  default for its TUI and Desktop). The kiro-cli ACP process, the settings call
  and both auth checks (`verifyAuth()` and `verifyAuthAsync()`) now start with a
  hidden console; `kiro-cli` is still found through the Windows shell as before.

## [3.3.1] - 2026-10-13

### Fixed

- The system prompt is no longer re-sent with every prompt. Each turn used to
  add another full copy to the kiro session's history (about 4.5k tokens per turn
  with OpenCode). It is now sent once per kiro session, and again when it changes,
  after kiro compacts or clears the session, after kiro-cli restarts, after a
  cancelled or failed send, or on every prompt while context usage is at or above
  70%. If kiro compacts during a long tool loop below 70% usage, the instructions
  can be missing until the next prompt.
- The default agent prompt now tells the model that earlier instructions stay
  in force until a newer block arrives. If you set `agentPrompt`, remove any
  wording that says instructions come with each request.
- Stopping the provider no longer hangs when a connection to its internal
  tool-bridge (IPC) server is still open, as happened with Bun 1.4.

## [3.3.0] - 2026-10-01

### Added

- `verifyAuthAsync({ fresh: true })`: skips a warm memo and runs a new
  `kiro-cli whoami` probe. A probe already in flight is joined rather than
  duplicated, and the result replaces the memo shared with the sync
  `verifyAuth()`, so a following default call on either path reads it.
  Without options `verifyAuthAsync()` behaves exactly as before (5s memo,
  coalescing, never rejects). The `VerifyAuthOptions` type is exported.
- `AuthStatus.inconclusive` (always `true` when present): set by both
  `verifyAuth()` and `verifyAuthAsync()` when kiro-cli is installed but the
  whoami probe could not answer, that is, it timed out or could not be spawned
  at all (an error such as `ENOENT` or `EACCES` with no exit status). In that
  case `authenticated: false` is a default rather than evidence, so consumers
  deciding on a logout should not treat it as one. It is absent when kiro-cli
  answered, including a non-zero exit that still printed output, and on every
  `installed: false` result. The `--version` step is unchanged: a timeout there
  still means `installed: true` and whoami decides, any other failure still
  means `installed: false`, and that step never sets `inconclusive`.
- `KIRO_NOT_LOGGED_IN_REASON` (`"not-logged-in"`) and
  `isKiroNotLoggedInError(value)`: a stable machine-readable marker for the
  provider's not-logged-in errors and a matcher for it. Two errors carry
  `data.reason === KIRO_NOT_LOGGED_IN_REASON`: the `KiroACPError` raised when
  `initialize` or `session/new` times out and `whoami` reports logged out, and
  the `KiroACPError` (code `-32603`) now emitted on the stream when a turn fails
  with `-32603` and `whoami` corroborates a logout (previously a plain `Error`
  with the same message). The matcher checks the marker first and falls back to
  the provider's own not-logged-in phrases on a string or any `{ message }`
  value, so it also works on errors a host has re-wrapped as plain `Error`. It
  never throws. The generic `-32603` mapping (whoami says logged in) carries no
  marker.
  The marker is now attached only when `kiro-cli whoami` answered logged out;
  an inconclusive probe (timeout or spawn failure) or a missing kiro-cli carries
  no marker and keeps the generic error.
- `stallReason(hint)`: derives a short reason from a stall hint (a kiro-cli
  ERROR log line). It prefers the `kind:` value when present (for example
  `kind: ModelOverloadedError`), otherwise the first error-kind-like word (for
  example `ConverseStreamError`), and drops a trailing `Error`, so both yield
  `ModelOverloaded` and `ConverseStream`. Returns `undefined` when no such token
  exists. Never throws.
- `providerMetadata.kiro.status.reason`: next to `stalledMs` and `hint`, the
  result of `stallReason` on the full ANSI-stripped, whitespace-collapsed kiro-cli
  ERROR log line before `hint` is truncated, present only when a reason can be
  derived. Calling `stallReason(hint)` on the displayed, truncated hint may return
  a different reason or `undefined`.

### Changed

- The stall notice's closing line now ends with the short reason in parentheses
  when one can be derived from the kiro-cli log hint: `output resumed after Ns
  (ModelOverloaded)` when output arrives again (whether as new text or as tool
  calls handed back to the application) and `turn ended after Ns without
  further output (ModelOverloaded)` when the turn ends first. Without a reason
  the wording is unchanged from 3.2.0.

### Fixed

- The requested effort is now applied to each ACP session before its prompt.
  Previously it was applied once per model instance, so later sessions, reloads
  and switching back to an earlier variant could run with kiro-cli's default effort.
  The selected model is likewise applied per session, so a non-default Kiro model
  no longer falls back to kiro-cli's default model on later sessions or after a restart.

### Known limitations

These issues are pre-existing, with fixes planned for the next release:

- After compaction or a history rewrite, the provider can start a fresh kiro-cli
  session without replaying earlier history when the prompt contains no assistant
  or tool messages (for example, a host checkpoint sent as a user message). The
  summary or next turn can then miss context.
- When a host sends a title or other auxiliary request concurrently with a main
  turn that has no tools, under the same session affinity, the saved kiro-cli
  session can end up pointing at the title or auxiliary request's session. Later
  turns can then lose context.

## [3.2.0] - 2026-09-04

### Added

- `stall` provider setting (`{ afterMs?, live? }`): detects when kiro-cli goes
  silent during a turn, which is what an overloaded backend looks like while
  kiro-cli retries. `afterMs` defaults to `10_000`; `0` disables the watchdog.
  With the default `live: "reasoning"`, the stream carries a short reasoning
  fragment while the turn is stalled (a notice when the silence threshold is
  reached, refreshed at each further threshold, and a closing line: "output
  resumed after Ns" once output arrives, or "turn ended after Ns without
  further output" if the turn ends first); `live: "off"` streams nothing.
- `providerMetadata.kiro.status = { stalledMs, hint? }` on the turn's final
  `text-end` or `reasoning-end`, next to the credits, whenever the turn
  stalled. `stalledMs` is the total time the turn spent stalled; `hint` is the
  most recent ERROR line `kiro-cli` wrote to its own chat log during the turn
  (ANSI-stripped, truncated), present only when the log is readable.
- `providerMetadata.kiro.turnWallMs` on the `finish` part: wall-clock time
  from sending the prompt until the finish event, measured by the provider.
  It sits next to kiro-cli's own `turnDurationMs`, which is unchanged. The
  `kiro` object is now always present on `finish`; when `kiro-cli` reports no
  session metadata it contains `turnWallMs` only.

### Changed

- The `kiro-cli settings mcp.noInteractiveTimeout` call made when a client
  starts no longer blocks the event loop and runs once per process for each
  distinct `mcpTimeout` value instead of on every start.

### Fixed

- `stop()` now releases the IPC server, tools file, pending requests and
  session state even when the `kiro-cli` process has already exited or
  crashed; previously an early return left them behind. It remains safe to
  call more than once.
- The per-instance agent config written to `.kiro/agents/` is removed when the
  client stops, and configs left behind by earlier crashed processes
  (`opencode-*.json` older than 7 days) are swept when a new one is written.

## [3.1.1] - 2026-09-03

### Changed

- Documentation-only release: the published README now documents
  `verifyAuthAsync()`, lists the `effort`, `efforts` and `contextWindows`
  provider settings, and states the supported Node.js version (20+, matching
  `engines.node`).
- `verifyAuthAsync()` carries an `@since 3.1.0` tag; its JSDoc no longer
  references an internal cache-reset helper.
- No runtime changes.

## [3.1.0] - 2026-09-02

### Added

- `verifyAuthAsync()`: a non-blocking twin of `verifyAuth()`. It runs the same
  `kiro-cli --version` and `kiro-cli whoami` probe and returns the same
  `AuthStatus`, but the two spawns never block the event loop. It shares the
  short-TTL result cache and the per-command timeouts with `verifyAuth()`,
  coalesces concurrent callers onto one in-flight probe, and never rejects: a
  missing `kiro-cli` resolves to `{ installed: false, authenticated: false }` and
  a failing or timed-out `whoami` resolves to `authenticated: false`.
- `engines.node` now declares the supported Node.js floor as `>=20`.

## [3.0.0] - 2026-07-18

See the [v3.0.0 tag](https://github.com/NachoFLizaur/kiro-acp-ai-provider/releases/tag/v3.0.0)
and its commit history for the changes in this release.

[4.2.2]: https://github.com/NachoFLizaur/kiro-acp-ai-provider/compare/v4.2.1...v4.2.2
[4.2.1]: https://github.com/NachoFLizaur/kiro-acp-ai-provider/compare/v4.2.0...v4.2.1
[4.2.0]: https://github.com/NachoFLizaur/kiro-acp-ai-provider/compare/v4.1.0...v4.2.0
[4.1.0]: https://github.com/NachoFLizaur/kiro-acp-ai-provider/compare/v4.0.1...v4.1.0
[4.0.1]: https://github.com/NachoFLizaur/kiro-acp-ai-provider/compare/v4.0.0...v4.0.1
[4.0.0]: https://github.com/NachoFLizaur/kiro-acp-ai-provider/compare/v3.3.2...v4.0.0
[3.3.2]: https://github.com/NachoFLizaur/kiro-acp-ai-provider/compare/v3.3.1...v3.3.2
[3.3.1]: https://github.com/NachoFLizaur/kiro-acp-ai-provider/compare/v3.3.0...v3.3.1
[3.3.0]: https://github.com/NachoFLizaur/kiro-acp-ai-provider/compare/v3.2.0...v3.3.0
[3.2.0]: https://github.com/NachoFLizaur/kiro-acp-ai-provider/compare/v3.1.1...v3.2.0
[3.1.1]: https://github.com/NachoFLizaur/kiro-acp-ai-provider/compare/v3.1.0...v3.1.1
[3.1.0]: https://github.com/NachoFLizaur/kiro-acp-ai-provider/compare/v3.0.0...v3.1.0
[3.0.0]: https://github.com/NachoFLizaur/kiro-acp-ai-provider/releases/tag/v3.0.0

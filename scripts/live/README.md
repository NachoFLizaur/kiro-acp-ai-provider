# Live checks after a CLI update

Build, then run against a logged-in kiro-cli on macOS or Linux:

```sh
bun run build
bun scripts/live/run.ts
bun scripts/live/run.ts --engine v2
```

The first command has **no engine option**: it exercises the production v3 default and its classified fallback. Use `--engine v3` to require v3 with no fallback. The default model is `claude-haiku-5.5`, effort `low`; choose supported values with `--model` and `--effort`. A rejected configuration is a failure, not a reason to ignore it. These checks use built `dist`, not the unit-test preload.

Preview without loading the SDK, reading login state, making scratch files or starting Kiro:

```sh
bun scripts/live/run.ts --dry-run
bun scripts/live/run.ts --engine v2 --dry-run
bun scripts/live/run.ts --only startup,mode,cross-engine,wrapper-fallback,wrapper-no-v2,shutdown --max-prompts 0 --dry-run
```

Remove `--dry-run` only when ready to run the real checks. `--list` and `--help` also preview. `--only` selects names, in the listed order. Dry runs validate the case list, not CLI compatibility.

## Cost and results

The hard default cap is **30 ACP prompts**, counted just before the wire write, including replay, retries and follow-ups with images or PDFs. Set a smaller cap with `--max-prompts` (zero is allowed). Each case also has its listed maximum; exhausted budgets reject before sending bytes. Cases do not retry failed checks. Tool-result continuations may reuse a pending prompt; a newly settled turn or recovery can need another one. The list is an upper bound, not a credit estimate. Compaction may cost extra credits beyond counted prompts.

| Case | Maximum ACP prompts when selected alone |
| --- | ---: |
| startup, mode, configuration, cross-engine, wrapper-fallback, wrapper-no-v2, models, shutdown | 0 each |
| host-tool, parallel, large-result, unknown-replay, hostile-workspace, compact, context-usage, stall-hint, credits, pdf-attached | 1 each |
| steering, cancel-next, settled-next, restart-load, lost-turn, crash-next, clear, pdf-tool | 2 each |
| pdf-rejected | 3 |

Host-tool, parallel, restart-load and credits can share a baseline, which a failed or skipped case discards; it does not require parallel delivery. `parallel` requires one prompt, one exact-bridge one-time approval per executed call, both results in the answer and no built-in/foreign execution. It records overlap, host-step grouping and generic Tool Call wrappers without asserting scheduling or coalescing; a wrapper must still be ours and approved once. A full list's isolated-case maxima sum to 29; sharing can lower that, and model behavior can still exhaust a case cap. The 30 global cap does not increase any case's maximum.

The table and new `live-report-<timestamp>.json` contain PASS, FAIL or SKIP, safe detail, engine choice, CLI version and actual prompt counts. `--report FILE` selects a new path; existing files are never overwritten. Reports contain no account output, raw protocol, stderr, secret canaries or tool data. Any FAIL exits nonzero. SKIP is inconclusive, never proof of compatibility or safety; it cannot hide a permission violation. Each case times out after 60 seconds (`--timeout-seconds`). A case that fails, times out or is skipped is aborted, then its clients are stopped and its remaining work must end, each within 35 seconds, and no process may be left; the next case starts with new clients. Otherwise the case is FAIL and the remaining cases are FAIL "not run", so late work is never counted in another case. A separate watchdog kills the worker process group after the case timeout plus 80 seconds for each case.

## What is checked

- Default/forced selection, named fallback and refusal. Wrappers reject `--workspace-trust`, remove `customAgents` before Kiro sees them, or reject only the `v2` value. The last must leave default v3 working and explicit v2 failing without a flagless retry. Wrapper identities are distinct so compatibility caches cannot cross fault scenarios. The warning appears once per worker process, not once per wrapper, and must name the cause of the fallback that printed it. Each fallback must have the cause that its wrapper produces. `cross-engine`, `wrapper-fallback` and `wrapper-no-v2` need v3: they are SKIP when the SDK refuses v3 of the unchanged CLI as unsupported.
- Configuration M: a v3 status needs an observed launch of that client with `--agent-engine v3` and `--workspace-trust untrusted`; an empty read-only process cwd (`0555`) inside an owned private parent (`0700`) at exec; nonempty inline agent and built-in denies on new/load; exact bridge selectors; strict load; ready mode before prompts; one offered one-time approval per observed bridge call. v3 options may contain one-time allow and reject choices, including reject-always. Selecting any always choice, offering always-allow, foreign approvals and unconfirmed sessions fail.
- v3 mode and saved-agent IDs come from observed inline requests, including the toolless startup probe. A normal reference session supplies the configured inline ID before seeding a saved mapping or same-name workspace agent. Bridge prefixes use the separate configured agent label, not that mode ID. Missing identity evidence fails the check; no production API is added.
- `hostile-workspace` runs on the requested engine, or on the one that starts by default, and its detail names that engine. The scratch workspace holds parts that Kiro loads when nothing isolates it: a same-name agent, AGENTS.md, a steering file, a skill and an MCP server with the bridge's prefix; on v3 also a file included by the steering file, on v2 also the agent's own hooks. No canary may appear in the answer or in any message from Kiro, no marker command may run, process and session directories must lie outside the workspace, the only bridge must be the built `dist/mcp-bridge.mjs`, and `.kiro` must stay unchanged with no new file or directory. On v2 the active mode must also be the private profile. A PASS says that no sign of the workspace configuration was observed and that nothing was written there, **not that nothing was read**. The v3 fixture also has hook files, but Kiro 3.13.0 did not run them over ACP without isolation either, so a PASS says nothing about them. Global Kiro configuration can still affect observations.
- Cross-engine acquisition runs both directions with zero prompts and checks that each mapping was saved and that foreign saved IDs are not loaded. It uses the SDK's internal acquisition seam and real native session creation; a missing seam fails rather than silently skipping.
- `large-result` on v3 needs page 1 with a result id, then a successful call of the own-bridge paging reader that page 1 names, for a later page of that result whose text shows the marker, and the marker in the answer. An unpaged result fails, and so does a later page whose text Kiro does not show. v2 has no paging reader; there the check only confirms that none was used and that the marker arrived.
- Parallel tools, steering, cancellation, healthy settled-session reuse, retained-turn replay after process loss, restart/load and unknown-session replay. Steering needs the tool result in the answer and Kiro's report that it injected the message into the running turn. The message after a cancelled call is sent at once and must lead to a new prompt and a new call. `crash-next` kills only after text arrives while the native prompt is pending; no text or an already-settled prompt is SKIP, not a successful crash test. A real mid-answer kill must produce a stream error, then a new tool prompt must complete. Partial output becomes assistant history before the next query. Details include `next.errors` summaries and the `next.finish` reason, including setup failures; raw messages are not logged, only a bounded message-prefix hash and known diagnostic categories.
- PDFs on v3; the three cases are SKIP on v2 and need a model that reads PDFs. Each file has a random code word in compressed text, which may appear only in the answer, never as text in a prompt. `pdf-attached` and `pdf-tool` need the document on the wire once and the word in the answer. `pdf-rejected` sends half of a file: Kiro must reject it, one replay in a new session must leave it out with one warning, and plain text must then continue in that session. If Kiro accepts the file, the case is SKIP.
- Native compact, which Kiro must report as completed; clear, after which the model must answer NONE when asked for the earlier text; context usage and per-turn credits, with the engine that reported them. `stall-hint` forces a notice with effort `max`; absent a real qualifying ERROR line it is SKIP. It never edits Kiro's log.
- Shutdown must leave no owned descendants or tools files **before** forced cleanup. There is no agent-file deletion, profile repair or v3 migration check.

## Login and scratch safety

An existing real-home `kiro-cli whoami` must confirm login before ACP starts. The guard is installed before that preflight. No login, logout, settings edit or updater is allowed. Log in normally outside this runner; it never attempts recovery by logging in. A normal Kiro refresh can still update the original credential store.

No login database, WAL or SSO cache is copied. HOME and USERPROFILE stay unchanged. SDK XDG data/config/cache/state and TMPDIR use private scratch directories. The CLI guard restores the original XDG paths for the real CLI, so its account store stays in place; on macOS HOME also keeps its native store. Do not run during another login/account change.

Because HOME is unchanged, Kiro also loads your global settings, agents and steering. They can affect prompts and results; scratch SDK directories are not a sandbox for CLI configuration.

The parent hashes `~/.kiro/settings/*.json` and the `~/.kiro/agents` tree before guarded whoami and after cleanup. Links are hashed as links, not followed. Changes fail; no real file is restored or overwritten. This is detection, not a sandbox for account or CLI writes.

The runner refuses a temporary directory that other users can write to without the sticky bit. Scratch ownership is written in a hidden staging directory before atomic publication. While the login check or the worker may still use the directory, a file named `active` in it says so: `preflight`, `launching`, or the worker's process-group id. It is removed only when the login check has settled or no process of that group is left.

The runner removes its own scratch only without that file. An interrupt during the login check waits up to 25 seconds for it, because it cannot be cancelled; an interrupt or a watchdog stop during the checks kills the worker group and waits for it to be gone. Further interrupts do not shorten this. If either does not end in time, the runner keeps the directory, prints its path, reports settings and agents as not verified, and exits. An interrupt or a watchdog stop has its own FAIL row in the report. The exit code after an interrupt is 130 (SIGINT) or 143 (SIGTERM).

Stale cleanup removes only `kiro-live-*` directories of the current user whose runner is dead and whose `active` file is absent or names a dead group. Missing, linked, foreign, oversized or unreadable markers, live owners or groups, symlink roots and unpublished staging directories stay untouched. Nested links are not followed by removal. A killed runner (SIGKILL) cannot clean up; if it died during the login check or the worker launch, its directory stays. Inspect such leftovers manually rather than deleting by prefix alone.

The PATH guard allows only ACP, whoami and version commands. Internal observation is passive except for prompt refusal at the budget boundary. Unexpected observation shapes fail checks, not permission policy. These developer-only scripts are not packaged, matched as tests or called by CI/package scripts. Their additive check is:

```sh
bun node_modules/typescript/bin/tsc --noEmit -p scripts/live/tsconfig.json
```

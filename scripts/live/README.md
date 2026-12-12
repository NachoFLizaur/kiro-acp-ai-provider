# Live checks

Re-run these checks after each kiro-cli update. They exercise the built provider
against the real CLI, including tool permissions, recovery and shutdown. They are
not unit tests and are not run by CI.

Requires Bun, Node, macOS or Linux, and an existing Kiro login. Build first:

```sh
bun run build
bun scripts/live/run.ts --engine v3
bun scripts/live/run.ts --engine v2
```

The default model is `claude-haiku-5.5`, with effort `low`. Override with `--model`
and `--effort`. Configuration checks fail if that model does not expose the
requested effort; choose a supported model and value rather than ignoring it.

A full run uses **up to 15 ACP prompts**, sharing the host-tool/parallel
baseline with restart and credits checks. Tool-result continuations do not spend
another prompt. `--max-prompts` defaults to 18 and counts at the wire send boundary,
including automatic recovery. Each case can send at most two prompts. Failed
checks are not retried; later checks can fail when the budget is exhausted. These
are paid model requests, not a cost estimate in credits.

Both engines need up to 15 prompts for the normal full run; the default cap leaves
three extra. Per-case cost is the same for v2 and v3:

| Case | Normal full run | Maximum when selected alone |
| --- | ---: | ---: |
| startup, mode, configuration, models, shutdown | 0 each | 0 each |
| host-tool | 1 | 1 |
| parallel | 0 (shared baseline) | 1 |
| large-result | 1 | 1 |
| steering | 1 | 1 |
| cancel-next | 2 | 2 |
| restart-load | 1 (shared baseline) | 2 |
| unknown-replay | 1 | 1 |
| crash-next | 1–2 | 2 |
| agent-deleted | 0–1 | 1 |
| credits | 0 (earlier finish) | 1 |
| compact | 1, plus any compaction charge | 1 |
| clear | 2 | 2 |
| context-usage | 1 | 1 |
| stall-hint | 1 | 1 |

`stall-hint` uses effort `max` and a 50 ms silence threshold to exercise the notice.
The hint check is inconclusive unless Kiro writes a qualifying ERROR during the
turn. It never injects an error into Kiro's log. `compact` exercises the native
operation; its backend summarization can cost credits beyond the ACP prompt count.

`crash-next` offers no tools while asking for a long streamed answer, then kills
the client after its first text delta. The next prompt offers tools on that same
client. No retry is spent: no text, or a prompt already settled before the kill,
produces `SKIP` with an inconclusive reason. A kill issued while the prompt is
pending must produce an error part or the case fails. Details include finish
reason and tool-call count. Success costs two prompts; a skip costs one.

```sh
bun scripts/live/run.ts --engine v3 --dry-run
bun scripts/live/run.ts --engine v3 --only host-tool,parallel,shutdown --max-prompts 2
bun scripts/live/run.ts --engine v2 --only restart-load --timeout-seconds 90 --report restart.json
```

`--dry-run` (also `--list`) only parses arguments and lists cases. It does not
import the built SDK, build, read credentials, or invoke Kiro. Case names are
listed in execution order. `--only` selects cases, not their order. Shared setup
is automatic, so a selected case can use more prompts than it would in a full
run, but never more than the maximum shown in the list.

The table columns are `case | result | detail | prompts`. Prompts are actual ACP
requests charged to that row, not SDK stream segments. Any `FAIL` makes the exit
code nonzero. `SKIP` is inconclusive, not a pass; it does not make the exit code
nonzero by itself, and it never overrides a permission/mode violation. A failed
parallel check can mean the model serialized its calls;
it still needs investigation. The JSON report contains the same verdicts,
engine, model, effort, CLI version and budget. By default it is written to a new
`live-report-<timestamp>.json` in the current directory. Existing report files are
never overwritten. Reports contain no raw wire frames or account output.

The runner never copies a login database, WAL file or AWS SSO cache. Copying a
refresh token can break the real login: Kiro may rotate the token in the copy,
then cleanup deletes the only new token. Instead, the CLI uses the real login
in place, with the original HOME and USERPROFILE. A preflight `kiro-cli whoami`
must confirm an existing login before any ACP process starts. A logged-out or
inconclusive answer stops the run. Log in normally outside the runner; it never
attempts login or refresh recovery. A normal CLI refresh, if needed, updates the
original store rather than a disposable copy.

Because HOME is unchanged, Kiro also loads your global settings, agents and
steering. They can affect prompts and results; scratch SDK directories are not a
sandbox for CLI configuration.

The SDK gets a scratch project, XDG data/config/cache/state directories and
TMPDIR. Its session mappings stay under the scratch XDG_DATA_HOME, even though
HOME is unchanged. The PATH wrapper restores the original XDG paths for CLI
children so Linux also uses its real login store. On macOS the CLI database is
under HOME/Library/Application Support/kiro-cli and ignores XDG_DATA_HOME; HOME
is never replaced. Kiro can still read and update its real account state, so do
not run these checks during another login or account change.

Before whoami and after the worker, the parent hashes `~/.kiro/settings/*.json`
and the `~/.kiro/agents` tree. Any difference fails the run. It does not restore
or overwrite real files. Inspect a reported change before another run. These
checks detect configuration changes; they do not sandbox the CLI's account.

At live startup, leftover `kiro-live-*` regular directories under the temporary
directory are removed. Symlink roots and other prefixes are left alone, nested
links are not followed, and an active owner PID is preserved. Dry runs do not
perform cleanup. Before login preflight, scratch ownership is recorded in a hidden
staging directory and published by atomic rename, so another run cannot delete it
while login is pending. Normal exit and interrupts remove the current scratch directory;
SIGKILL can leave published scratch for the next live startup. An unpublished
`.kiro-live-*` staging directory is left alone; remove it manually only when no
runner is active. No login copies are created.

The PATH guard permits only ACP, version and whoami commands and refuses all
settings commands, login, logout and updates. It does not change permissions or
trust settings. Only the SDK's own bridge can run tools, using offered
`allow_once` permissions. Wire observation is passive except for the prompt cap.
Shutdown is checked before forced cleanup, so cleanup cannot turn a leak into a
pass. Each case has a 60-second timeout (`--timeout-seconds` changes it); a separate
process-group watchdog also bounds a stuck worker. Interrupts clean up the worker
group and scratch directory. As with any process, SIGKILL cannot run cleanup.

The script uses internal SDK observation points to check the real wire. If those
change, update the checks rather than weakening permission or mode assertions.
The v3 deletion check reloads while the file is missing; v2 checks restoration
on restart, since it selects its agent through process arguments. A deletion
that fails closed before prompting saves one prompt.
The runner is deliberately separate from the package: only `dist` is published,
package build entries are explicit, and the live scripts are separately
typechecked. These files do not match Bun's test filenames. No package scripts or CI steps invoke it.

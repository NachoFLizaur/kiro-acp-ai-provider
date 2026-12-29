# Security Policy

## Supported versions

Only the latest published release is supported. Fixes land on the newest version on npm.

## Scope and threat model

Authentication belongs to the official `kiro-cli` and its platform credential store, or to an API key that the host supplies in `KIRO_API_KEY`, through its environment or `env`. The SDK does not store that key; it hands it to `kiro-cli` in the environment of the process. The SDK asks `whoami` for login status; it does not copy login databases or manage token refresh itself. Kiro may refresh its real store in place. Prompts and tool data are relayed to that local process over ACP and then handled under the service's data policy.

When the IPC / MCP bridge is used, the library runs a small HTTP server on an ephemeral port of `127.0.0.1`, not exposed to the network. Every endpoint except `/health` needs a random secret, one per client. The file that passes the secret to the bridge is kept in a verified private directory. Bridge code comes only from the SDK's embedded source or an adjacent file with the same bytes; for extracted copies, the `node` launcher (Node.js or Bun acting as `node`) checks the size and SHA-256 of the bytes it reads and executes exactly those bytes. Filesystem ACLs are not audited.

Bridge MCP entries clear `NODE_OPTIONS`, `NODE_PATH`, `NODE_REPL_EXTERNAL_MODULE`, `BUN_OPTIONS`, and `KIRO_API_KEY` before launch without changing the host environment. This does not isolate runtime configuration files in the process working directory. Kiro's own child processes, such as its other MCP servers, can inherit the key.

v3 is the default: untrusted workspace launch, a fresh private process cwd, an inline agent on every new/load request, built-in denies, and no workspace agent file. Mode and tools readiness must be confirmed before prompts or approvals. Only that session's exact bridge may receive an offered one-time approval; always approvals and workspace hooks are not enabled. Unsupported startup can fall back to v2 with one warning; unclassified crashes, login failures and timeouts do not authorize fallback. Explicit v3 refuses instead.

On v3 and configured-agent v2, Kiro does not load workspace Kiro configuration. Project instructions come from the host. Kiro can still inspect files for validation; this is not a zero-filesystem-read guarantee. User-global Kiro configuration remains Kiro's own input.

Configured-agent v2 uses verified private profile, process and session directories, excludes workspace Kiro configuration and global agent definitions, and refuses unproven origins with no blanket tool trust. Agentless v2 keeps Kiro-native behavior and runs in the workspace. The private directories of v3 and configured-agent v2 lie outside the workspace unless it contains every possible location, and never under its `.kiro`. Windows ownership and DACLs are not audited.

Tool-result admission reads cached ownership. Cancelled or unusable owners cannot receive late output through their old bridge; refusal carries fixed text. Host cancellation notifications are optional integration hooks, not proof that a host executor stopped. Recovery uses a new confirmed session and bounded, escaped replay with paired calls/results. On v3, clear creates an empty replacement; v2 forwards Kiro's own command. Saved engine/agent mappings prevent cross-engine loads. Persistence is best-effort, not a cross-process transaction guarantee.

Out of scope:

| Area | Where to report |
| ---- | --------------- |
| Bugs in `kiro-cli` or the Kiro service | Amazon Web Services |
| How the Kiro service handles your data | Governed by AWS policy |
| Misconfiguration in the consuming application | The consumer, not this library |

## Reporting a vulnerability

Please report security issues privately through GitHub. Open the repo's **Security** tab and choose **Report a vulnerability** to file a private advisory.

Do not open a public issue for security problems.

Include what you found, affected version, and steps to reproduce if you have them.

## AI-generated reports

Low-effort or obviously AI-generated security reports may be closed without a response. Please only open a report you have understood and verified yourself.

## What to expect

This is a single-maintainer project, so responses are best effort. Expect an initial acknowledgement within about 7 days. Fixes for confirmed issues ship as a new npm release and are disclosed once a patch is available.

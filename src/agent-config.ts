import { mkdirSync, writeFileSync, renameSync, unlinkSync, readdirSync, statSync, lstatSync } from "node:fs"
import { randomBytes } from "node:crypto"
import { join, dirname, basename } from "node:path"
import { deriveToolTimeLimits } from "./tool-time-limit"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AgentConfigOptions {
  name?: string
  mcpBridgePath: string
  toolsFilePath: string
  cwd: string
  prompt?: string
  model?: string
  mcpTimeout?: number
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Sanitize a name for safe use in file paths. */
function sanitizeName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_")
}

/**
 * Resolve the on-disk path of an agent config:
 * `<dir>/.kiro/agents/<name>[-<instanceId>].json`.
 *
 * Single source of truth for the path template; writeAgentConfig and
 * removeAgentConfig both derive from it so they can never disagree.
 */
export function agentConfigPath(dir: string, name: string, instanceId?: string): string {
  const safeName = sanitizeName(name)
  const suffix = instanceId ? `-${instanceId}` : ""
  return join(dir, ".kiro", "agents", `${safeName}${suffix}.json`)
}

/** Agent config files older than this are considered abandoned by the sweep. */
const STALE_AGENT_CONFIG_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Filename pattern for the stale sweep. Matches the DEFAULT agent name
 * (`opencode`) with an instance suffix only, so configs written under a custom
 * agent name are never touched by the sweep - by design, since the sweep
 * cannot know which custom names belong to this package.
 */
const STALE_AGENT_CONFIG_PATTERN = /^opencode-[a-zA-Z0-9_-]+\.json$/

// ---------------------------------------------------------------------------
// Config generation
// ---------------------------------------------------------------------------

/**
 * Name of the MCP server that serves a tools file.
 *
 * The unique suffix from the tools file path gives each session its own
 * server name, which prevents kiro-cli from merging tools across sessions
 * sharing the same workspace.
 */
export function getMcpServerName(agentName: string | undefined, toolsFilePath: string): string {
  const toolsBaseName = basename(toolsFilePath, ".json")
  const segments = toolsBaseName.split("-")
  const streamSuffix = segments.length >= 3 ? segments[segments.length - 1] : ""
  return streamSuffix
    ? `${(agentName ?? "kiro-acp")}-tools-${streamSuffix}`
    : `${(agentName ?? "kiro-acp")}-tools`
}

/** The value of one `mcpServers` map entry in an agent config. */
export interface McpServerConfigEntry {
  command: string
  args: string[]
  cwd: string
}

/** Share bridge command arguments between agent configs and session requests. */
export function mcpServerEntry(options: {
  mcpBridgePath: string
  toolsFilePath: string
  cwd: string
  timeoutMs?: number
}): McpServerConfigEntry {
  return {
    command: "node",
    args: [options.mcpBridgePath, "--tools", options.toolsFilePath,
      "--timeout-ms", String(options.timeoutMs ?? deriveToolTimeLimits().bridgeMs)],
    cwd: options.cwd,
  }
}

/**
 * Generate the agent configuration object for kiro-cli.
 *
 * Configures: MCP-only tools (no built-ins), auto-approve all MCP calls,
 * MCP bridge server via stdio, and a meta-prompt that follows the latest
 * `<system_instructions>` block received in the session
 * (see `KiroACPLanguageModel` for when the block is sent).
 */
export function generateAgentConfig(options: AgentConfigOptions): Record<string, unknown> {
  const mcpServerName = getMcpServerName(options.name, options.toolsFilePath)
  const mcpServerRef = `@${mcpServerName}`

  return {
    name: options.name ?? "kiro-acp",
    tools: [mcpServerRef],
    allowedTools: [mcpServerRef],
    includeMcpJson: false,
    mcpServers: {
      [mcpServerName]: mcpServerEntry({
        mcpBridgePath: options.mcpBridgePath,
        toolsFilePath: options.toolsFilePath,
        cwd: options.cwd,
        timeoutMs: deriveToolTimeLimits(options.mcpTimeout).bridgeMs,
      }),
    },
    prompt:
      options.prompt ??
      `You are a coding assistant that operates under different agent identities. Your identity, behavior, and instructions are defined by the <system_instructions> block received in this session. A <system_instructions> block received earlier in this session stays in force until a newer one arrives. Always follow the most recent <system_instructions> block received in this session as your primary directive — it defines who you are, how you behave, and what tools you should use. Only if no <system_instructions> block has been received in this session, act as a helpful coding assistant that follows instructions precisely and uses tools proactively. If a tool call fails, retry it or try alternative approaches — do not assume a tool is permanently unavailable based on a single failure.`,
    ...(options.model ? { model: options.model } : {}),
  }
}

/**
 * Generate a tool-less agent config for sessions that don't need MCP tools.
 * Prevents kiro-cli from trying to start a stale MCP bridge.
 */
export function generateToollessAgentConfig(options: { name?: string; prompt?: string; model?: string }): Record<string, unknown> {
  return {
    name: options.name ?? "kiro-acp",
    tools: [],
    allowedTools: [],
    includeMcpJson: false,
    mcpServers: {},
    prompt:
      options.prompt ??
      `You are a coding assistant that operates under different agent identities. Your identity, behavior, and instructions are defined by the <system_instructions> block received in this session. A <system_instructions> block received earlier in this session stays in force until a newer one arrives. Always follow the most recent <system_instructions> block received in this session as your primary directive — it defines who you are, how you behave, and what tools you should use. Only if no <system_instructions> block has been received in this session, act as a helpful coding assistant that follows instructions precisely and uses tools proactively. If a tool call fails, retry it or try alternative approaches — do not assume a tool is permanently unavailable based on a single failure.`,
    ...(options.model ? { model: options.model } : {}),
  }
}

/**
 * Write an agent config to `.kiro/agents/<name>[-<instanceId>].json`
 * atomically (temp file + rename). Returns the path.
 *
 * After a successful write, runs a best-effort sweep of the same directory
 * (see sweepStaleAgentConfigs). The sweep never affects the file just written
 * and never causes the write to fail.
 */
export function writeAgentConfig(
  dir: string,
  name: string,
  config: Record<string, unknown>,
  instanceId?: string,
): string {
  const filePath = agentConfigPath(dir, name, instanceId)

  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  writeFileSync(tmpPath, JSON.stringify(config, null, 2) + "\n", { encoding: "utf-8", mode: 0o600 })
  renameSync(tmpPath, filePath)

  sweepStaleAgentConfigs(dirname(filePath), filePath)

  return filePath
}

function assertAgentDirectories(dir: string): void {
  let path = dir
  for (const part of [".kiro", "agents"]) {
    path = join(path, part)
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (info && !info.isDirectory()) throw new Error("Agent configuration requires real directories")
  }
}

/** @internal Checks directories before and after mkdir; v3 refuses unsafe paths before profile writes. */
export function writeV3AgentConfig(dir: string, name: string, config: Record<string, unknown>, instanceId?: string): string {
  assertAgentDirectories(dir)
  mkdirSync(join(dir, ".kiro", "agents"), { recursive: true, mode: 0o700 })
  assertAgentDirectories(dir)
  return writeAgentConfig(dir, name, config, instanceId)
}

/** Best-effort removal of this instance's profile and, when requested, regular numbered backups; never throws. */
export function removeAgentConfig(dir: string, name: string, instanceId?: string, includeBackup = false): void {
  if (includeBackup) { try { assertAgentDirectories(dir) } catch { return } }
  const path = agentConfigPath(dir, name, instanceId)
  const candidates = [path]
  if (includeBackup) {
    try {
      const prefix = `${basename(path)}.bak`
      for (const entry of readdirSync(dirname(path))) {
        if (entry === prefix || (entry.startsWith(`${prefix}.`) && /^\d+$/.test(entry.slice(prefix.length + 1)))) candidates.push(join(dirname(path), entry))
      }
    } catch {}
  }
  for (const candidate of candidates) {
    try {
      if (candidate !== path && !lstatSync(candidate).isFile()) continue
      unlinkSync(candidate)
    } catch {
      // Already gone or not removable.
    }
  }
}

function sweepStaleAgentConfigs(agentsDir: string, keepPath: string): void {
  let entries: string[]
  try {
    entries = readdirSync(agentsDir)
  } catch {
    return
  }

  const cutoff = Date.now() - STALE_AGENT_CONFIG_MS
  for (const entry of entries) {
    if (!STALE_AGENT_CONFIG_PATTERN.test(entry)) continue
    const candidate = join(agentsDir, entry)
    if (candidate === keepPath) continue
    try {
      const info = statSync(candidate)
      if (!info.isFile() || info.mtimeMs >= cutoff) continue
      unlinkSync(candidate)
    } catch {
      // Vanished between readdir and stat, or not removable; skip it.
    }
  }
}

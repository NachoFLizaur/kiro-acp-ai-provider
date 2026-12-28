import { mkdirSync, writeFileSync, renameSync } from "node:fs"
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
 * Shared path template for the compatibility writer.
 */
export function agentConfigPath(dir: string, name: string, instanceId?: string): string {
  const safeName = sanitizeName(name)
  const suffix = instanceId ? `-${instanceId}` : ""
  return join(dir, ".kiro", "agents", `${safeName}${suffix}.json`)
}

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
  env?: Record<string, string>
}

/** Inherited variables that would load code into the bridge or change its runtime, and the API key it does not need. */
export const CLEARED_BRIDGE_ENVIRONMENT = {
  NODE_OPTIONS: "", NODE_PATH: "", NODE_REPL_EXTERNAL_MODULE: "", BUN_OPTIONS: "", KIRO_API_KEY: ""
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
      [mcpServerName]: {
        ...mcpServerEntry({
          mcpBridgePath: options.mcpBridgePath,
          toolsFilePath: options.toolsFilePath,
          cwd: options.cwd,
          timeoutMs: deriveToolTimeLimits(options.mcpTimeout).bridgeMs,
        }),
        env: { ...CLEARED_BRIDGE_ENVIRONMENT },
      },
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
export function generateToollessAgentConfig(options: {
  name?: string; prompt?: string; model?: string
}): Record<string, unknown> {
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
 * @deprecated Configure an SDK agent instead; retained for compatibility.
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

  return filePath
}

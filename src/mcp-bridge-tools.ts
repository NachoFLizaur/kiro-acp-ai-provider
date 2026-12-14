// ---------------------------------------------------------------------------
// MCP Bridge — Tool Definitions
// ---------------------------------------------------------------------------

export interface MCPToolInputSchema {
  type: "object"
  properties: Record<string, { type: string; description?: string; default?: unknown; enum?: unknown[] }>
  required?: string[]
  additionalProperties?: boolean
}

export interface MCPToolDefinition {
  name: string
  description: string
  inputSchema: MCPToolInputSchema
}

export interface MCPToolsFile {
  tools: MCPToolDefinition[]
  cwd?: string
  ipcPort?: number
  ipcSecret?: string
  /** Reload definitions immediately before calls on a persistent bridge. */
  refreshOnCall?: boolean
  /** Snapshot the current turn before asynchronous IPC; omitted by legacy bridges. */
  laneGeneration?: string
  /** Exit when the SDK revokes this private definitions file.
   * @internal */
  retireOnRemoval?: boolean
}

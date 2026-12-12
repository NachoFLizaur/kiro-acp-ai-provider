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
  /** Reload definitions before calls on persistent bridges. @since 3.4.0 */
  refreshOnCall?: boolean
  /** Snapshot the turn before asynchronous IPC; cancelled generations cannot route.
   * Omitted on legacy bridges. @since 3.4.0 */
  laneGeneration?: string
}

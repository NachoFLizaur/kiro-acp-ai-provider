import { expect, test } from "bun:test"
import { generateAgentConfig } from "../src/index"

test("generated agent configs clear the runtime hooks and the API key a bridge would inherit", () => {
  const config = generateAgentConfig({
    name: "code", cwd: "/workspace", mcpBridgePath: "/sdk/mcp-bridge.mjs", toolsFilePath: "/tools/tools-12345678-aabbccdd.json",
  })
  const [entry] = Object.values(config.mcpServers as Record<string, { env?: Record<string, string> }>)
  expect(entry!.env).toEqual({ NODE_OPTIONS: "", NODE_PATH: "", NODE_REPL_EXTERNAL_MODULE: "", BUN_OPTIONS: "", KIRO_API_KEY: "" })
})

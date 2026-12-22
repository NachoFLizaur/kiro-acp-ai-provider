import { expect, test } from "bun:test"
import { generateAgentConfig } from "../src/agent-config"
import { inlineAgent } from "../src/kiro-engine"

test("the default inline agent keeps earlier instructions in force like the v2 profile", () => {
  const legacy = generateAgentConfig({ cwd: "/project", mcpBridgePath: "/bridge", toolsFilePath: "/tools" }).prompt as string
  for (const agentPrompt of [undefined, " "]) {
    const prompt = inlineAgent({ cwd: "/project", agent: "code", agentPrompt }, []).prompt as string
    expect(prompt).toContain("stays in force until a newer one arrives")
    expect(prompt.startsWith(legacy)).toBe(true)
    expect(prompt).toContain("Use only the tools supplied by the client.")
  }
  expect(inlineAgent({ cwd: "/project", agentPrompt: "Own prompt" }, []).prompt).toBe("Own prompt")
})

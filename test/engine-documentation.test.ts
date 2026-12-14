import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

test("engine guidance matches the shipped default, fallback, identity and permission contract", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8")
  const engines = readme.split("## Engines\n")[1]!.split("## Configuration")[0]!
  for (const text of ["v3 is the default", "--workspace-trust untrusted", "fresh private, empty directory", "writes no agent file or `.bak`",
    "On v3 and on v2 with an `agent`, Kiro does not load the workspace Kiro configuration (steering, skills, agents, `mcp.json`, hooks).",
    "Project instructions come from the host; for OpenCode, that means `AGENTS.md` and its `instructions` setting.",
    "not a promise of zero filesystem reads", 'engine: "v2"', 'engine: "v3"', "one warning per process", "Spawn errors, crashes, login failures and timeouts",
    "A mapping from another engine is never loaded", "Old untagged mappings count as v2", "3.9.0", "3.10.2", "getEngineStatus()"])
    expect(engines).toContain(text)
  expect(engines.match(/Kiro does not load the workspace Kiro configuration/g)).toHaveLength(1)
  expect(engines.match(/steering/g)).toHaveLength(1)
  const v2 = "v2 is Kiro's previous engine and no longer receives new features. The SDK keeps it as a fallback for kiro-cli installations that cannot run v3."
  expect(engines).toContain(v2)
  expect(readme.split(v2)).toHaveLength(2)
  expect(engines).not.toMatch(/deprecated|removal date|will be removed/i)
  expect(readme).not.toContain("The default engine is pinned with")
  expect(readme).not.toContain("Kiro always streams reasoning")
  expect(readme).not.toContain("ACP doesn't support native fork/truncate")
  expect(readme).not.toContain("~1-2s")
  expect(readme).toContain("deduplicate per assistant message")
  expect(readme).toContain("empty** confirmed replacement")
  expect(readme).toContain("The host must bind that notification")
  const security = readFileSync(new URL("../SECURITY.md", import.meta.url), "utf8")
  expect(security).toContain("On v3 and configured-agent v2, Kiro does not load workspace Kiro configuration.")
  expect(security).not.toContain("On both engines, Kiro does not load workspace Kiro configuration.")
})

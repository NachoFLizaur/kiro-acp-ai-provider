import { expect, spyOn } from "bun:test"
import { v3Harness } from "./v3-fixtures"
import { isolatedTests } from "./v3-contract-process"

const test = isolatedTests(import.meta.url)
test("v3 warns once per process about ignored blanket trust across clients", async () => {
  const h = v3Harness({ trustAllTools: true }), warn = spyOn(console, "warn").mockImplementation(() => {})
  const clones = [h.client, h.client.clone(), h.client.clone()]
  try {
    for (const client of clones) await client.start()
    const messages = warn.mock.calls.map(args => args.join(" ")).filter(message => message.includes("trustAllTools"))
    expect(messages).toHaveLength(1)
    expect(messages[0]).toContain("no effect on v3")
    expect(messages[0]).toContain('engine: "v2"')
    expect(messages[0]).toContain("Kiro-native agentless")
  } finally { for (const client of clones) await client.stop(); warn.mockRestore(); await h.dispose() }
})

test("explicit native agentless v2 keeps blanket trust without the v3 warning", async () => {
  const h = v3Harness({ engine: "v2", agent: undefined, trustAllTools: true }), warn = spyOn(console, "warn").mockImplementation(() => {})
  try {
    await h.client.start()
    expect(warn.mock.calls.some(args => args.join(" ").includes("trustAllTools"))).toBe(false)
    expect(h.spawn.mock.calls[0]![1]).toContain("--trust-all-tools")
  } finally { warn.mockRestore(); await h.dispose() }
})

import { expect, test } from "bun:test"
import { createKiroAcp } from "../src/kiro-acp-provider"
import { failureFixture } from "./failure-fixtures"
import { v3Harness } from "./v3-fixtures"

const prompt: any = [
  { role: "user", content: [{ type: "text", text: "old" }] },
  { role: "assistant", content: [{ type: "text", text: "x".repeat(6000) }] },
  { role: "user", content: [{ type: "text", text: "next" }] }
]

for (const engine of ["v2", "v3"] as const) test.each([
  [{ contextWindow: 0 }, { contextWindows: { model: 300 } }],
  [{ contextWindow: NaN }, { contextWindows: { model: -1 }, contextWindow: 300 }],
  [undefined, { contextWindows: { model: 1.5 }, contextWindow: 300 }],
])(`${engine}: an unusable window setting does not hide the next one: %j`, async (overrides, settings) => {
  const h: any = engine === "v2" ? failureFixture() : v3Harness()
  const provider = createKiroAcp({ cwd: h.cwd, agent: "code", engine, stall: { afterMs: 0 }, ...settings } as any)
  try {
    for await (const _ of (await provider("model", overrides).doStream({ prompt })).stream) {}
    const text = h.processes.flatMap((p: any) => p.messages).find((m: any) => m.method === "session/prompt").params.prompt[0].text
    expect(text.length).toBeLessThanOrEqual(1200)
  } finally { await provider.shutdown(); await h.dispose() }
})

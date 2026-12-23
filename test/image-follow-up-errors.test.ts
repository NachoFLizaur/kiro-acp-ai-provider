import { expect, test } from "bun:test"
import { heldCallsFixture, PNG, calls, results, user } from "./held-calls-fixture"

for (const engine of ["v2", "v3"] as const) test(`${engine} an image follow-up marks the failed siblings of the image result`, async () => {
  const ids = ["good", "bad", "denied", "image"], h = await heldCallsFixture(engine, ids)
  try {
    await h.send([user("task")])
    await h.send([user("task"), calls(...ids), results({
      good: { type: "text", value: "GOOD OUTPUT" },
      bad: { type: "error-text", value: "missing <file>" },
      denied: { type: "execution-denied" },
      image: { type: "content", value: [PNG] },
    })])
    const text = h.prompts[1].prompt[0].text
    expect(text).toContain('<tool_result tool="echo">\nGOOD OUTPUT\n</tool_result>')
    expect(text).toContain('<tool_result tool="echo" status="error">\nmissing &lt;file&gt;\n</tool_result>')
    expect(text).toContain('<tool_result tool="echo" status="error">\nTool execution denied\n</tool_result>')
    expect(text).toContain('<tool_result tool="echo">\n(no text output)\n</tool_result>')
    expect(text).toContain('The calls marked status="error" failed.')
  } finally { await h.dispose() }
})

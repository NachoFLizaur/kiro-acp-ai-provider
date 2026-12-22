import { expect, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { failureFixture } from "./failure-fixtures"
import { v3Harness } from "./v3-fixtures"

const user = (text: string, images = 0): any => ({ role: "user", content: [
  { type: "text", text }, ...Array.from({ length: images }, () => ({ type: "file", mediaType: "image/png", data: "aW1n" }))] })
const history = Array.from({ length: 100 }, (_, i) => [
  user(`turn ${i}`), { role: "assistant", content: [{ type: "text", text: "a".repeat(1000) }] }]).flat()
const callAndResult = (images: number): any[] => [
  { role: "assistant", content: [{ type: "tool-call", toolCallId: "c", toolName: "look", input: {} }] },
  { role: "tool", content: [{ type: "tool-result", toolCallId: "c", toolName: "look", output: { type: "content", value: [
    { type: "text", text: "RESULT" }, ...Array.from({ length: images }, () => ({ type: "image-data", data: "aW1n", mediaType: "image/png" }))] } }] }
]

for (const engine of ["v2", "v3"]) {
  const send = async (prompt: any[], contextWindow: number): Promise<string> => {
    const h: any = engine === "v2" ? failureFixture() : v3Harness()
    try {
      const model = new KiroACPLanguageModel("model", { client: h.client, contextWindow, stall: { afterMs: 0 } })
      for await (const _ of (await model.doStream({ prompt })).stream) {}
      return h.processes.flatMap((p: any) => p.messages).find((m: any) => m.method === "session/prompt").params.prompt[0].text
    } finally { await h.dispose() }
  }

  test(`${engine}: attached images take room from the replayed history`, async () => {
    const query = "q".repeat(40_000)
    expect((await send([...history, user(query)], 20_000)).length).toBeGreaterThan(75_000)
    const text = await send([...history, user(query, 2)], 20_000)
    expect(text.length).toBeLessThanOrEqual(60_000)
    expect(text.length).toBeGreaterThan(55_000)
    const results = await send([...history, user(query), ...callAndResult(2)], 20_000)
    expect(results.length).toBeLessThanOrEqual(60_000)
    expect(results).toContain("RESULT")
  })

  test(`${engine}: a query that fits without its images is not refused`, async () => {
    const query = "q".repeat(39_000)
    const text = await send([...history, user(query, 3)], 10_000)
    expect(text).toEndWith(`${query}\n[Image: image/png]\n[Image: image/png]\n[Image: image/png]`)
    expect(text).toContain("[Earlier conversation truncated.]")
    expect(await send([user(query), ...callAndResult(3)], 10_000)).toContain("Earlier tool call: look")
  })
}

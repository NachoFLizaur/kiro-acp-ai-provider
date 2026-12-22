import { expect, test } from "bun:test"
import { mergeSessionConfig } from "../src/kiro-engine"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

const placeholder = (model: string) => [{ id: "model", currentValue: model, options: [{ value: model }] }]
const ids = (options: Array<{ id: string }>) => options.map(option => option.id)

test("an update for the same model keeps its known effort options", () => {
  const merged = mergeSessionConfig(v3ConfigOptions("model", "high"), placeholder("model"))
  expect(merged.find(option => option.id === "effortLevel")).toEqual({ id: "effortLevel", currentValue: "high", options: [{ value: "low" }, { value: "medium" }, { value: "high" }] })
})

test("an update for another model never keeps the previous model's effort options", () => {
  expect(ids(mergeSessionConfig(v3ConfigOptions("model"), placeholder("other")))).toEqual(["model"])
  expect(ids(mergeSessionConfig([v3ConfigOptions("model")[1]!], placeholder("model")))).toEqual(["model"])
  expect(mergeSessionConfig(v3ConfigOptions("model", "low"), v3ConfigOptions("model", "high")).find(option => option.id === "effortLevel")?.currentValue).toBe("high")
})

test("a requested effort is still applied after an update that names only the model", async () => {
  const h = v3Harness()
  h.handle((message, proc) => {
    if (message.method !== "session/set_config_option") return
    proc.reply(message.id, { configOptions: v3ConfigOptions("model", message.params.value) }); return true
  })
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    h.processes.at(-1)!.notify("session/update", { sessionId, update: { sessionUpdate: "config_option_update", configOptions: placeholder("model") } })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(await h.client.setEffort(sessionId, "high")).toEqual({ success: true, message: "" })
    expect(h.processes.at(-1)!.messages.filter(message => message.method === "session/set_config_option").map(message => message.params.value)).toEqual(["high"])
  } finally { await h.dispose() }
})

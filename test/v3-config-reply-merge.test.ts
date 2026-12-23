import { expect, test } from "bun:test"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

const effort = (value: string) => ({ id: "effortLevel", currentValue: value, options: ["low", "medium", "high"].map(value => ({ value })) })

async function setterFixture(notified: (mode: string) => unknown[], reply: unknown[]) {
  const h = v3Harness()
  await h.client.start()
  const { sessionId } = await h.client.createSession()
  h.handle((m, p) => {
    if (m.method !== "session/set_config_option") return
    p.notify("session/update", { sessionId, update: { sessionUpdate: "config_option_update", configOptions: notified(h.client.getResidentSession(sessionId)!.modes.currentModeId) } })
    p.reply(m.id, { configOptions: reply })
    return true
  })
  return { ...h, sessionId, session: () => h.client.getResidentSession(sessionId)!, effort: async () => (await h.client.requestEffortOptions(sessionId))?.baselineEffort }
}

test("a setter reply confirms the model when only the mode was notified meanwhile", async () => {
  const h = await setterFixture(mode => [{ id: "mode", currentValue: mode }], v3ConfigOptions("other"))
  try {
    await h.client.setModel(h.sessionId, "other")
    expect(h.session().models.currentModelId).toBe("other")
  } finally { await h.dispose() }
})

test("a setter reply keeps an effort that was notified after the request", async () => {
  const h = await setterFixture(() => [effort("low")], v3ConfigOptions("model", "medium"))
  try {
    await h.client.setModel(h.sessionId, "model")
    expect(h.session().models.currentModelId).toBe("model")
    expect(await h.effort()).toBe("low")
  } finally { await h.dispose() }
})

test("a setter reply for an older model restores neither that model nor its effort", async () => {
  const h = await setterFixture(() => v3ConfigOptions("other"), v3ConfigOptions("model", "high"))
  try {
    await h.client.setEffort(h.sessionId, "high")
    expect(h.session().models.currentModelId).toBe("other")
    expect(await h.effort()).toBeUndefined()
  } finally { await h.dispose() }
})

test("a setter reply completes a notification that named only the new model", async () => {
  const h = await setterFixture(() => [{ ...v3ConfigOptions()[0], currentValue: "other" }], [...v3ConfigOptions("other"), effort("high")])
  try {
    await h.client.setModel(h.sessionId, "other")
    expect(h.session().models.currentModelId).toBe("other")
    expect(await h.effort()).toBe("high")
  } finally { await h.dispose() }
})

test("an effort that is not in force is not reported as selected", async () => {
  const h = await setterFixture(() => [effort("low")], v3ConfigOptions("model", "high"))
  try {
    expect((await h.client.setEffort(h.sessionId, "high")).success).toBe(false)
    expect(await h.effort()).toBe("low")
  } finally { await h.dispose() }
})

test("a setter reply that selects another model drops the effort notified for the old one", async () => {
  const h = await setterFixture(() => [effort("low")], [...v3ConfigOptions("other"), effort("high")])
  try {
    await h.client.setModel(h.sessionId, "other")
    expect(h.session().models.currentModelId).toBe("other")
    expect(await h.effort()).toBe("high")
  } finally { await h.dispose() }
})

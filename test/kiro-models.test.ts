import { afterEach, describe, expect, spyOn, test } from "bun:test"
import {
  ACPClient,
  type ACPSession,
  type CommandResult,
  type EffortOptionsResult,
  type InitializeResult,
} from "../src/acp-client"
import { rememberApiKey } from "../src/api-key"
import { v2Engine } from "../src/kiro-engine"
import { keyRejected } from "../src/kiro-log-hint"
import { listModels } from "../src/kiro-models"
import { v3ConfigOptions, v3Harness, v3Initialize } from "./v3-fixtures"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const installedSpies: Array<{ mockRestore(): void }> = []

function track<T extends { mockRestore(): void }>(spy: T): T {
  installedSpies.push(spy)
  return spy
}

function runtimeSession(
  modelIds: readonly string[],
  currentModelId = modelIds[0]!,
): ACPSession {
  return {
    sessionId: "runtime-session",
    modes: { currentModeId: "code", availableModes: [] },
    models: {
      currentModelId,
      availableModels: modelIds.map((modelId) => ({
        modelId,
        name: `Name for ${modelId}`,
      })),
    },
  }
}

function installLifecycle(session: ACPSession, events: string[]): void {
  track(spyOn(ACPClient.prototype, "start")).mockImplementation(async () => {
    events.push("start")
    return {
      agentInfo: { name: "kiro-cli", version: "test" },
      agentCapabilities: {},
    } satisfies InitializeResult
  })
  track(spyOn(ACPClient.prototype, "createSession")).mockImplementation(async () => {
    events.push("session")
    return session
  })
  track(spyOn(ACPClient.prototype, "stop")).mockImplementation(async () => {
    events.push("stop")
  })
}

afterEach(() => {
  for (const installedSpy of installedSpies.splice(0).reverse()) {
    installedSpy.mockRestore()
  }
})

describe("listModels", () => {
  test("preserves exact runtime IDs and discovers opaque efforts serially", async () => {
    const ids = ["Runtime/Alpha.v2", " runtime-beta ", "Runtime/Empty"] as const
    const events: string[] = []
    const session = runtimeSession(ids, ids[0])
    let selectedModel = session.models.currentModelId
    installLifecycle(session, events)

    track(spyOn(ACPClient.prototype, "executeCommand")).mockImplementation(
      async (_sessionId, command, args): Promise<CommandResult> => {
        selectedModel = args.value as string
        events.push(`${command}:${selectedModel}`)
        return { success: true, message: "selected" }
      },
    )
    track(spyOn(ACPClient.prototype, "requestEffortOptions")).mockImplementation(
      async (): Promise<EffortOptionsResult> => {
        events.push(`options:${selectedModel}`)
        if (selectedModel === ids[0]) {
          return {
            runtimeEfforts: ["balanced-plus", "MAX.v2"],
            baselineEffort: "balanced-plus",
          }
        }
        if (selectedModel === ids[1]) {
          return {
            runtimeEfforts: ["Future/Burst!"],
            baselineEffort: "Future/Burst!",
          }
        }
        return { runtimeEfforts: [] }
      },
    )
    track(spyOn(ACPClient.prototype, "setModel")).mockImplementation(
      async (_sessionId, modelId) => {
        events.push(`restore:${modelId}`)
      },
    )

    const models = await listModels({ cwd: "/runtime-catalog" })

    expect(models.map((model) => model.modelId)).toEqual(ids)
    expect(models.map(({ runtimeEfforts, baselineEffort }) => ({
      runtimeEfforts,
      baselineEffort,
    }))).toEqual([
      {
        runtimeEfforts: ["balanced-plus", "MAX.v2"],
        baselineEffort: "balanced-plus",
      },
      {
        runtimeEfforts: ["Future/Burst!"],
        baselineEffort: "Future/Burst!",
      },
      {
        runtimeEfforts: [],
        baselineEffort: undefined,
      },
    ])
    expect(Object.hasOwn(models[2]!, "runtimeEfforts")).toBe(true)
    expect(Object.hasOwn(models[2]!, "baselineEffort")).toBe(false)
    expect(events).toEqual([
      "start",
      "session",
      `model:${ids[0]}`,
      `options:${ids[0]}`,
      `model:${ids[1]}`,
      `options:${ids[1]}`,
      `model:${ids[2]}`,
      `options:${ids[2]}`,
      `restore:${ids[0]}`,
      "stop",
    ])
  })

  test("returns required empty efforts when options are unavailable", async () => {
    const ids = [
      "Runtime/Unsupported",
      "Runtime/Unavailable",
      "Runtime/Failed",
    ] as const
    const events: string[] = []
    const session = runtimeSession(ids)
    let selectedModel = session.models.currentModelId
    installLifecycle(session, events)

    track(spyOn(ACPClient.prototype, "executeCommand")).mockImplementation(
      async (_sessionId, _command, args): Promise<CommandResult> => {
        selectedModel = args.value as string
        events.push(`switch:${selectedModel}`)
        return selectedModel === ids[0]
          ? { success: false, message: "unsupported" }
          : { success: true, message: "selected" }
      },
    )
    track(spyOn(ACPClient.prototype, "requestEffortOptions")).mockImplementation(
      async (): Promise<EffortOptionsResult | undefined> => {
        events.push(`options:${selectedModel}`)
        if (selectedModel === ids[1]) return undefined
        throw new Error("options unavailable")
      },
    )
    track(spyOn(ACPClient.prototype, "setModel")).mockImplementation(
      async (_sessionId, modelId) => {
        events.push(`restore:${modelId}`)
        throw new Error("restoration unavailable")
      },
    )

    const models = await listModels({ cwd: "/fallback-catalog" })

    expect(models.map(({ modelId, runtimeEfforts, baselineEffort }) => ({
      modelId,
      runtimeEfforts,
      baselineEffort,
    }))).toEqual([
      {
        modelId: ids[0],
        runtimeEfforts: [],
        baselineEffort: undefined,
      },
      {
        modelId: ids[1],
        runtimeEfforts: [],
        baselineEffort: undefined,
      },
      {
        modelId: ids[2],
        runtimeEfforts: [],
        baselineEffort: undefined,
      },
    ])
    expect(models.every((model) => Object.hasOwn(model, "runtimeEfforts"))).toBe(true)
    expect(events).toEqual([
      "start",
      "session",
      `switch:${ids[0]}`,
      `switch:${ids[1]}`,
      `options:${ids[1]}`,
      `switch:${ids[2]}`,
      `options:${ids[2]}`,
      `restore:${ids[0]}`,
      "stop",
    ])
  })

  test("removes spoofed raw effort observations before applying validated discovery", async () => {
    const ids = [
      "Runtime/Switch-Failed",
      "Runtime/Options-Unavailable",
      "Runtime/Observed",
    ] as const
    const events: string[] = []
    const session = runtimeSession(ids)
    session.models.availableModels = ids.map((modelId) => ({
      modelId,
      name: `Name for ${modelId}`,
      description: `Description for ${modelId}`,
      transportMetadata: { preserved: modelId },
      runtimeEfforts: ["spoofed"],
      baselineEffort: "spoofed",
    }))
    let selectedModel = session.models.currentModelId
    installLifecycle(session, events)

    track(spyOn(ACPClient.prototype, "executeCommand")).mockImplementation(
      async (_sessionId, _command, args): Promise<CommandResult> => {
        selectedModel = args.value as string
        if (selectedModel === ids[0]) throw new Error("switch unavailable")
        return { success: true, message: "selected" }
      },
    )
    track(spyOn(ACPClient.prototype, "requestEffortOptions")).mockImplementation(
      async (): Promise<EffortOptionsResult | undefined> => {
        if (selectedModel === ids[1]) return undefined
        return {
          runtimeEfforts: ["observed/Future.v2"],
          baselineEffort: "not-observed",
        }
      },
    )
    track(spyOn(ACPClient.prototype, "setModel")).mockImplementation(async () => {})

    const models = await listModels({ cwd: "/spoofed-catalog" })

    expect(models.slice(0, 2).map((model) => model.runtimeEfforts)).toEqual([[], []])
    expect(models.every((model) => Object.hasOwn(model, "runtimeEfforts"))).toBe(true)
    expect(models.slice(0, 2).every((model) => !Object.hasOwn(model, "baselineEffort"))).toBe(
      true,
    )
    expect(models[2]?.runtimeEfforts).toEqual(["observed/Future.v2"])
    expect(Object.hasOwn(models[2]!, "baselineEffort")).toBe(false)
    expect(models).toMatchObject(
      ids.map((modelId) => ({
        description: `Description for ${modelId}`,
        transportMetadata: { preserved: modelId },
      })),
    )
  })

  test("stops in finally when discovery fails before a model can be restored", async () => {
    const events: string[] = []
    track(spyOn(ACPClient.prototype, "start")).mockImplementation(async () => {
      events.push("start")
      return {
        agentInfo: { name: "kiro-cli", version: "test" },
        agentCapabilities: {},
      }
    })
    track(spyOn(ACPClient.prototype, "createSession")).mockImplementation(async () => {
      events.push("session-failed")
      throw new Error("session unavailable")
    })
    track(spyOn(ACPClient.prototype, "stop")).mockImplementation(async () => {
      events.push("stop")
    })
    const restore = track(spyOn(ACPClient.prototype, "setModel"))

    await expect(listModels({ cwd: "/failed-catalog" })).rejects.toThrow(
      "session unavailable",
    )
    expect(restore).not.toHaveBeenCalled()
    expect(events).toEqual(["start", "session-failed", "stop"])
  })
})

for (const engine of ["v2", "v3"] as const) {
  test(`${engine} model listing starts its process with the environment overrides`, async () => {
    const h = v3Harness({ engine })
    try {
      await listModels({ cwd: h.cwd, engine, env: { KIRO_API_KEY: "made-up-key-0123456789" } })
      const environments = h.spawn.mock.calls.map(call => call[2].env!)
      expect(environments.length).toBeGreaterThan(0)
      for (const env of environments) {
        expect(env.KIRO_API_KEY).toBe("made-up-key-0123456789")
        expect(env.PATH).toBe(process.env.PATH)
      }
      h.spawn.mockClear()
      await listModels({ cwd: h.cwd, engine })
      expect(h.spawn.mock.calls.at(-1)![2].env!.KIRO_API_KEY).toBe(process.env.KIRO_API_KEY)
    } finally { await h.dispose() }
  })

  test(`${engine} model listing names a missing model list`, async () => {
    const h = v3Harness({ engine })
    h.handle((m, p) => {
      if (m.method !== "session/new") return
      const mode = m.params._meta?.kiro?.modeId ?? "kiro-acp-model-catalog", sessionId = `unlisted-${m.id}`
      p.notify("_kiro/tools/didChange", { sessionId, tags: [] })
      p.reply(m.id, {
        sessionId, modes: { currentModeId: mode, availableModes: engine === "v2" ? [{ id: mode, name: "Agent" }] : [] },
        ...(engine === "v3" ? { configOptions: [{ id: "mode", currentValue: mode, options: [] }] } : {}),
      })
      return true
    })
    try {
      await expect(listModels({ cwd: h.cwd, engine })).rejects.toMatchObject({
        name: "KiroACPError", data: { reason: "model-options-unavailable" },
      })
    } finally { await h.dispose() }
  })
}

// Lines as kiro-cli 3.14.0 writes them.
const BEARER = "The bearer token included in the request is invalid."
const v3Lines = {
  "a bearer error": `[ExperimentConfigService] GetFeatureConfiguration failed {"error":"name=AccessDeniedException message=${BEARER} httpStatus=403","action":"served defaults"}`,
  "an invalid token": 'modelFallback.chains.unavailable {"outcome":"failed","errorType":"AccessDeniedException","error":"Invalid token"}',
  "no access": '[ExperimentConfigService] GetFeatureConfiguration failed {"error":"name=AccessDeniedException message=no access to this httpStatus=400","action":"served defaults"}',
  "a denied list": 'models.refresh.failed {"errorType":"AccessDeniedException","statusCode":400}',
  "a server error": 'models.refresh.failed {"errorType":"InternalServerException","statusCode":500}',
}
const governance = (error: string) =>
  `\x1b[31mERROR\x1b[0m \x1b[2mchat_cli_v2::agent::acp::session_manager\x1b[0m\x1b[2m:\x1b[0m \x1b[2m349:\x1b[0m Failed to get governance config from API \u2014 MCP disabled, web tools disabled \x1b[3me\x1b[0m\x1b[2m=\x1b[0m${error}`
const v2Lines = {
  "an invalid token": governance("AccessDeniedError [AccessDeniedException]: Invalid token"),
  "no access": governance("AccessDeniedError [AccessDeniedException]: no access to this"),
  "a server error": governance("InternalServerError [InternalServerException]: internal"),
  "a failed list": "\x1b[31mERROR\x1b[0m chat_cli_v2::cli::chat::legacy::model: 78: Failed to fetch models from API: service error",
}
const REJECTED = { name: "KiroACPError", message: "Kiro rejected the API key", code: -1, data: { reason: "api-key-rejected" } }
const UNAVAILABLE = { name: "KiroACPError", data: { reason: "model-options-unavailable" } }

/** A Kiro that opens sessions without a model list and writes `line` to a log of its own. */
function unlisted(engine: "v2" | "v3", line: string | undefined, key: string | undefined, age = 0) {
  const h = v3Harness({ engine, ...(key ? { env: { KIRO_API_KEY: key } } : {}) })
  const logDir = join(h.cwd, "logs"), path = join(logDir, "kiro.log")
  mkdirSync(logDir)
  // The path of the log that all kiro-cli v2 processes of the user share must not be used here.
  const shared = track(spyOn(v2Engine, "stallLog")).mockReturnValue({ path, format: "text" })
  const asked = track(spyOn(ACPClient.prototype, "getStallLog"))
  const wait = (ACPClient.prototype as any).waitForConfig, waits: number[] = []
  const hooks = { onWait(_ms: number) {} }
  // A tenth of the time, so that a missing list does not take seconds.
  track(spyOn(ACPClient.prototype as any, "waitForConfig")).mockImplementation(function (this: ACPClient, id: any, ready: any, ms = 2000) {
    waits.push(ms)
    hooks.onWait(ms)
    return wait.call(this, id, ready, ms / 10)
  } as any)
  let list = (_sessionId: string) => {}
  h.handle((m, p) => {
    if (m.method === "initialize" && engine === "v3") {
      const capabilities = v3Initialize.agentCapabilities
      p.reply(m.id, { ...v3Initialize, agentCapabilities: {
        ...capabilities, _meta: { kiro: { ...capabilities._meta.kiro, logging: { logDir } } } } })
      return true
    }
    if (m.method === "_kiro.dev/commands/execute") {
      p.reply(m.id, { success: false, message: "Failed to fetch models: service error" })
      return true
    }
    if (m.method !== "session/new") return
    const timestamp = new Date(Date.now() - age).toISOString()
    if (line !== undefined) writeFileSync(path, "File logging initialized\n" + (engine === "v2"
      ? `\x1b[2m${timestamp.replace("Z", "123Z")}\x1b[0m ${line}\n` : JSON.stringify({ timestamp, level: "warn", message: line }) + "\n"))
    const mode = m.params._meta?.kiro?.modeId ?? p.mode?.id ?? "kiro-acp-model-catalog", sessionId = `unlisted-${m.id}`
    p.notify("_kiro/tools/didChange", { sessionId, tags: (m.params.mcpServers ?? []).map((server: any) => ({ tag: `@${server.name}/echo`, source: "mcp" })) })
    p.reply(m.id, {
      sessionId, modes: { currentModeId: mode, availableModes: engine === "v2" ? [{ id: mode, name: "Agent" }] : [] },
      ...(engine === "v3" ? { configOptions: [{ id: "mode", currentValue: mode, options: [] }] } : {}),
    })
    list = () => p.notify("session/update", {
      sessionId, update: { sessionUpdate: "config_option_update", configOptions: [{ id: "mode", currentValue: mode, options: [] }, ...v3ConfigOptions()] } })
    return true
  })
  return { h, asked, shared, waits, hooks, sendList: () => list("") }
}

const madeUp = "made-up-key-0123456789"
for (const engine of ["v2", "v3"] as const) {
  for (const [name, line] of Object.entries(engine === "v2" ? v2Lines : v3Lines)) {
    const rejected = name === "an invalid token" || name === "a bearer error"
    test(`${engine} with a key: a missing list and ${name} in the log ${rejected ? "is a rejected key" : "stays an unavailable list"}`, async () => {
      const { h, waits } = unlisted(engine, line, madeUp)
      try {
        await expect(listModels({ cwd: h.cwd, engine, env: { KIRO_API_KEY: madeUp } })).rejects.toMatchObject(rejected ? REJECTED : UNAVAILABLE)
        expect(waits).toEqual(engine === "v2" ? [] : rejected ? [2000] : [2000, 6000])
      } finally { await h.dispose() }
    })
  }

  test(`${engine}: a rejection from before the start, or no log at all, says nothing about the key`, async () => {
    const line = (engine === "v2" ? v2Lines : v3Lines)["an invalid token"]
    for (const [text, age] of [[line, 60_000], [undefined, 0]] as const) {
      const { h } = unlisted(engine, text, madeUp, age)
      try {
        await expect(listModels({ cwd: h.cwd, engine, env: { KIRO_API_KEY: madeUp } })).rejects.toMatchObject(UNAVAILABLE)
      } finally { await h.dispose(); for (const spy of installedSpies.splice(0).reverse()) spy.mockRestore() }
    }
  })

  test(`${engine} without a key reads no log and waits no longer`, async () => {
    const { h, asked, waits } = unlisted(engine, (engine === "v2" ? v2Lines : v3Lines)["an invalid token"], undefined)
    try {
      const error = await listModels({ cwd: h.cwd, engine }).catch(error => error)
      expect(error).toMatchObject(UNAVAILABLE)
      expect(error.message).toBe(engine === "v2" ? "Kiro sent no model list" : "Model options did not become available within 2000ms")
      expect(asked).not.toHaveBeenCalled()
      expect(waits).toEqual(engine === "v2" ? [] : [2000])
    } finally { await h.dispose() }
  })

  test(`${engine} names a rejected key when a request selects its model`, async () => {
    for (const [key, name] of [[madeUp, "an invalid token"], [madeUp, "no access"], [undefined, "an invalid token"]] as const) {
      const { h } = unlisted(engine, (engine === "v2" ? v2Lines : v3Lines)[name], key)
      try {
        await h.client.start()
        const { sessionId } = await h.client.createSession()
        const rejected = key !== undefined && name === "an invalid token"
        await expect(h.client.setModel(sessionId, "model")).rejects.toMatchObject(rejected ? REJECTED : engine === "v3" ? UNAVAILABLE : {
          message: "Model selection was not confirmed: Failed to fetch models: service error", data: { reason: "model-not-confirmed" },
        })
      } finally { await h.dispose(); for (const spy of installedSpies.splice(0).reverse()) spy.mockRestore() }
    }
  })
}

test("v3 with a key goes on waiting for a slow list that the log does not explain", async () => {
  const { h, asked, waits, sendList } = unlisted("v3", undefined, madeUp)
  asked.mockImplementation(() => { setTimeout(sendList, 20); return { path: join(h.cwd, "logs", "kiro.log"), format: "jsonl" } })
  try {
    expect((await listModels({ cwd: h.cwd, engine: "v3", env: { KIRO_API_KEY: madeUp } })).map(model => model.modelId)).toEqual(["model", "other"])
    expect(waits).toEqual([2000, 6000])
    expect(asked).toHaveBeenCalledTimes(1)
  } finally { await h.dispose() }
})

test("v3 finds a rejection that is logged only during the longer wait", async () => {
  const { h, waits, hooks } = unlisted("v3", undefined, madeUp)
  hooks.onWait = ms => {
    if (ms === 6000) writeFileSync(join(h.cwd, "logs", "kiro.log"),
      JSON.stringify({ timestamp: new Date().toISOString(), level: "warn", message: v3Lines["an invalid token"] }) + "\n")
  }
  try {
    await expect(listModels({ cwd: h.cwd, engine: "v3", env: { KIRO_API_KEY: madeUp } })).rejects.toMatchObject(REJECTED)
    expect(waits).toEqual([2000, 6000])
  } finally { await h.dispose() }
})

for (const engine of ["v2", "v3"] as const) {
  const line = (engine === "v2" ? v2Lines : v3Lines)["an invalid token"], format = engine === "v2" ? "text" as const : "jsonl" as const
  const entry = (timestamp: string) => engine === "v2"
    ? `\x1b[2m${timestamp}\x1b[0m ${line}\n` : JSON.stringify({ timestamp, level: "warn", message: line }) + "\n"

  test(`${engine}: only a rejection logged since the start of the process counts, to the millisecond`, async () => {
    const h = v3Harness({ engine }), path = join(h.cwd, "kiro.log"), client = { getStallLog: () => ({ path, format }) }
    const start = (at: string, key?: string) => {
      const clock = spyOn(Date, "now").mockReturnValue(Date.parse(at))
      try { rememberApiKey(client, key) } finally { clock.mockRestore() }
    }
    const rejected = (timestamp: string) => { writeFileSync(path, entry(timestamp)); return keyRejected(client) }
    try {
      start("2026-12-28T17:30:51.500Z", madeUp)
      for (const before of ["2026-12-28T17:30:50.999Z", "2026-12-28T17:30:51Z", "2026-12-28T17:30:51.4Z", "2026-12-28T17:30:51.499Z", "2026-12-28T17:30:51.499999Z"])
        expect([before, await rejected(before)]).toEqual([before, false])
      for (const since of ["2026-12-28T17:30:51.5Z", "2026-12-28T17:30:51.500Z", "2026-12-28T17:30:51.500001Z", "2026-12-28T17:30:52Z"])
        expect([since, await rejected(since)]).toEqual([since, true])
      start("2026-12-28T17:30:53.000Z", madeUp)
      expect(await rejected("2026-12-28T17:30:52.999Z")).toBe(false)
      expect(await rejected("2026-12-28T17:30:53.000Z")).toBe(true)
      start("2026-12-28T17:30:54.000Z")
      expect(await rejected("2026-12-28T17:30:55.000Z")).toBe(false)
    } finally { await h.dispose() }
  })

  test(`${engine}: a restarted client does not count the rejection of its earlier process`, async () => {
    const h = v3Harness({ engine, env: { KIRO_API_KEY: madeUp } }), path = join(h.cwd, "kiro.log")
    track(spyOn(h.client, "getStallLog")).mockReturnValue({ path, format })
    try {
      await h.client.start()
      writeFileSync(path, entry(new Date().toISOString()))
      expect(await keyRejected(h.client)).toBe(true)
      await h.client.stop()
      await Bun.sleep(5)
      await h.client.start()
      expect(h.spawn).toHaveBeenCalledTimes(2)
      expect(await keyRejected(h.client)).toBe(false)
    } finally { await h.dispose() }
  })
}

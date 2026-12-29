import { ACPClient, KiroACPError, useOnce, type Model } from "./acp-client"
import { rejectedKeyError } from "./api-key"
import type { KiroEffort } from "./kiro-effort"
import { engineFor } from "./kiro-engine"
import { keyRejected } from "./kiro-log-hint"

export interface ListModelsOptions {
  cwd?: string
  engine?: "v2" | "v3"
  /** Environment overrides for the kiro-cli process, as in `createKiroAcp()`. @since 4.2.1 */
  env?: Record<string, string>
}

/** A normalized runtime `Model` plus its discovered effort options. */
export interface ModelWithEfforts extends Model {
  runtimeEfforts: KiroEffort[]
  baselineEffort?: KiroEffort
}

/** List runtime models and their opaque effort options. The process used for it ends in the background. */
export async function listModels(options?: ListModelsOptions): Promise<ModelWithEfforts[]> {
  const client = new ACPClient({
    cwd: options?.cwd ?? process.cwd(),
    agent: "kiro-acp-model-catalog",
    privateSessionCwd: true,
    engine: options?.engine,
    env: options?.env,
  })
  const end = useOnce(client)
  let sessionId: string | undefined
  let originalModelId: string | undefined

  try {
    await client.start()
    const session = await client.createSession()
    sessionId = session.sessionId
    const config = engineFor(client).config
    if (config) {
      await client.waitForModelOption(sessionId)
      return config.listModels(session)
    }
    // Kiro opens a session without a list when it cannot fetch one, also for an API key it rejects.
    if (!session.models) throw await keyRejected(client) ? rejectedKeyError()
      : new KiroACPError("Kiro sent no model list", -1, { reason: "model-options-unavailable" })
    originalModelId = session.models.currentModelId

    const models: ModelWithEfforts[] = []
    for (const model of session.models.availableModels) {
      const preservedModel = { ...model } as Model & Record<string, unknown>
      delete preservedModel.runtimeEfforts
      delete preservedModel.baselineEffort
      let runtimeEfforts: KiroEffort[] = []
      let baselineEffort: KiroEffort | undefined

      try {
        const switched = await client.executeCommand(
          session.sessionId,
          "model",
          { value: model.modelId },
        )
        if (switched.success) {
          const discovered = await client.requestEffortOptions(session.sessionId)
          if (discovered) {
            runtimeEfforts = [...discovered.runtimeEfforts]
            if (
              discovered.baselineEffort !== undefined &&
              runtimeEfforts.includes(discovered.baselineEffort)
            ) {
              baselineEffort = discovered.baselineEffort
            }
          }
        }
      } catch {
        // This model has no usable runtime effort options.
      }

      models.push({
        ...preservedModel,
        runtimeEfforts,
        ...(baselineEffort === undefined ? {} : { baselineEffort }),
      })
    }

    return models
  } finally {
    try {
      if (sessionId && engineFor(client).scopedTools) await client.closeSession(sessionId)
      if (sessionId && originalModelId) {
        try {
          await client.setModel(sessionId, originalModelId)
        } catch {
          // Restoration is best-effort; the process must still end.
        }
      }
    } finally {
      end()
    }
  }
}

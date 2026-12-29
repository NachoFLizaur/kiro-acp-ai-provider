import type { LanguageModelV3 } from "@ai-sdk/provider"
import { ACPClient, endForGood, type ACPClientOptions, type PermissionRequest, type PermissionDecision } from "./acp-client"
import { KiroACPLanguageModel, type KiroACPStallSettings } from "./kiro-acp-model"
import type { KiroEffort } from "./kiro-effort"
import { conversationDeletion } from "./conversation-deletion"
import { TurnRegistry, type CancelTurnOptions } from "./turn-registry"
import type { AffinityHashStore } from "./session-affinity"
import {
  claimConversation, disownSession, loadPersistedSession, loadPromptHashes, persistPromptHashes, loadPromptCancellation
} from "./session-storage"
import { observeSubClients } from "./subclient-lifecycle"
import { engineFor } from "./kiro-engine"
import { firstValidWindow } from "./replay-budget"
import type { KiroACPStallListener } from "./stall-signals"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface KiroACPProviderSettings {
  cwd?: string
  engine?: "v2" | "v3"
  /** @deprecated Has no effect. */
  model?: string
  agent?: string
  /** Adds blanket CLI trust only for agentless sessions; ignored with an agent. */
  trustAllTools?: boolean
  agentPrompt?: string
  onPermission?: (request: PermissionRequest) => PermissionDecision
  env?: Record<string, string>
  clientInfo?: { name: string; version: string; title?: string }
  sessionId?: string
  /** Unknown windows use a fixed replay cap and leave v3 input unknown, unlike v2's 1M estimate. */
  contextWindow?: number
  /** Per-model context windows keyed by model id, e.g. relayed from a host's model catalog (models.dev). Used when no per-call `contextWindow` override is given. */
  contextWindows?: Record<string, number>
  /** Explicit reasoning effort for every model from this provider. */
  effort?: KiroEffort
  /** Explicit per-model efforts keyed by model id. */
  efforts?: Record<string, KiroEffort>
  /** Time limit for one tool call, in minutes (default: 45). */
  mcpTimeout?: number
  /**
   * Stall watchdog: a turn counts as stalled when Kiro reports a problem with
   * its request to the model, or after a silence that Kiro does not explain.
   *
   * - `afterMs` (default `300_000`): limit for unexplained silence in ms; `0`
   *   disables the watchdog entirely, including Kiro's reports. v2 announces
   *   that Kiro writes a tool call, so the limit is then at least 10 minutes;
   *   on v3 a call that takes longer than this to write still looks silent.
   * - `live` (default `"reasoning"`): `"reasoning"` streams a reasoning
   *   fragment while the turn is stalled (Kiro's report in the SDK's words or
   *   `Kiro: no output for 300s - ...`, closed with `output resumed after Ns`);
   *   `"off"` streams nothing.
   *
   * v3's reports do not name their turn, so they are not shown while several
   * turns of one kiro-cli process wait for the model.
   *
   * Whenever a turn stalled, its final `text-end`/`reasoning-end` carries
   * `providerMetadata.kiro.status = { stalledMs, hint? }` next to the
   * credits; `hint` is the newest ERROR line kiro-cli wrote to its own
   * chat log during the turn, when readable.
   *
   * @since 3.2.0
   */
  stall?: KiroACPStallSettings
}

export interface KiroACPModelOverrides {
  contextWindow?: number
  /** Explicit model effort. Overrides the provider-level `effort`/`efforts` settings. */
  effort?: KiroEffort
}

export interface KiroACPProvider {
  (modelId: string, overrides?: KiroACPModelOverrides): LanguageModelV3
  languageModel(modelId: string, overrides?: KiroACPModelOverrides): LanguageModelV3
  /** Stop every kiro-cli of this provider for good; later requests are refused. */
  shutdown(): Promise<void>
  getClient(): ACPClient
  getSessionId(): string | null
  injectContext(summary: string): Promise<void>
  getTotalCredits(): number
  /** Cancel open or held turns by x-opencode-session-id; return true if any local cancel was issued. */
  cancelTurn(options: CancelTurnOptions): boolean
  /**
   * Delete the Kiro sessions that were created for one host session, by its x-opencode-session-id, and what was saved
   * for it. Call it when the user deletes the chat; children and forks are chats of their own. Sessions that anything
   * else uses are kept. Starts no `kiro-cli acp`, but v2 runs a `kiro-cli chat` command per session. Never rejects:
   * `true` means that nothing is left, or that what is left was noted and is tried again after the first answer of the
   * next start; `false` that a session could not be noted or read.
   */
  deleteConversation?(options: { sessionId: string }): Promise<boolean>
  /** Subscribe before host work so neither engine's cancellation can race the listener. */
  onToolCallCancelled?(listener: (callId: string) => void): () => void
  /**
   * Hear of every stall that starts from now on. Requests without tools send no events, whether plain chats, titles,
   * summaries or subagents, except one without `x-session-affinity` and `x-parent-session-id` that resumes `sessionId`.
   * With `live: "reasoning"`, a listener that answers a `start` with `true` shows the stall itself: the stream then has
   * no text about it. While an answer is pending the notice waits; without one by the end of the stall it is written then.
   * After unsubscribing, a listener still hears a stall that it knows up to its `end`. `afterMs: 0` turns the events off.
   */
  onStall?(listener: KiroACPStallListener): () => void
}

// ---------------------------------------------------------------------------
// Provider factory
// ---------------------------------------------------------------------------

/**
 * Create a KiroACP provider backed by a single kiro-cli process.
 *
 * ```ts
 * const kiro = createKiroAcp({ cwd: "/path/to/project" })
 * const model = kiro("claude-sonnet-4.6")
 * const result = await generateText({ model, prompt: "Hello!" })
 * await kiro.shutdown()
 * ```
 */
export function createKiroAcp(settings: KiroACPProviderSettings = {}): KiroACPProvider {
  const cancellationListeners = new Set<(callId: string) => void>()
  const stallListeners = new Set<KiroACPStallListener>()
  const clientOptions: ACPClientOptions = {
    cwd: settings.cwd ?? process.cwd(),
    engine: settings.engine,
    agent: settings.agent,
    trustAllTools: settings.trustAllTools,
    agentPrompt: settings.agentPrompt,
    onPermission: settings.onPermission,
    env: settings.env,
    clientInfo: settings.clientInfo,
    mcpTimeout: settings.mcpTimeout,
    onToolCallCancelled: callId => {
      for (const listener of [...cancellationListeners]) {
        try {
          listener(callId)
        } catch {}
      }
    },
    onSessionReplaced: (_previous, _replacement, affinities) => {
      for (const affinity of affinities) affinityPrompts.set(affinity, [])
    },
  }

  if (settings.sessionId) disownSession(settings.sessionId)
  const client = new ACPClient(clientOptions)

  // Lazy-init isolated ACPClient for ephemeral (toolless) flows — e.g.
  // toolless title-generation calls (from a host like opencode). Created on
  // first toolless doStream so projects that never use toolless flows pay no
  // extra process cost. Stopped from provider.shutdown() if it was created.
  let ephemeralClient: ACPClient | null = null
  let ended = false
  const getEphemeralClient = (): ACPClient => {
    if (!ephemeralClient) {
      ephemeralClient = new ACPClient(clientOptions)
      if (ended) endForGood(ephemeralClient)
    }
    return ephemeralClient
  }

  const deletion = conversationDeletion(client, () =>
    [client, ephemeralClient].flatMap(own => own && !ended && own.getEngineStatus().ready ? [own] : []))

  let lastModel: KiroACPLanguageModel | null = null
  const models = new Set<KiroACPLanguageModel>()

  // Session-affinity intercept state (tracked message hashes per affinity
  // key), shared by ALL models created from this provider instance so
  // cross-model continuation within one session is detected correctly —
  // one shared map per provider, never per model.
  const affinityPrompts = new Map<string, string[]>()
  const turns = new TurnRegistry()
  const owners = new Map<string, string>()
  const affinityStore: AffinityHashStore = {
    owner: (key, host) => {
      const claim = (id: string) => owners.get(id) ?? owners.set(id, claimConversation(clientOptions.cwd, id, host)).get(id)!
      // The forks of a fork are sent with its host id as their affinity.
      if (claim(key) !== host) claim(host)
      return claim(key)
    },
    load: (key) => settings.sessionId || loadPersistedSession(clientOptions.cwd, key)
      ? loadPromptHashes(clientOptions.cwd, key) ?? undefined
      : undefined,
    save: (key, hashes) => persistPromptHashes(clientOptions.cwd, key, hashes),
    cancelled: (key, hashes) => loadPromptCancellation(clientOptions.cwd, key, hashes),
    canRestoreToolResults: key =>
      engineFor(client).id === "v3" && loadPersistedSession(clientOptions.cwd, key)?.engine === "v3",
    markCancelled: (key, sessionId) => {
      if (loadPersistedSession(clientOptions.cwd, key)?.kiroSessionId !== sessionId) return
      const hashes = loadPromptHashes(clientOptions.cwd, key)
      if (hashes) persistPromptHashes(clientOptions.cwd, key, hashes, sessionId)
    },
  }

  const createModel = (modelId: string, overrides?: KiroACPModelOverrides): LanguageModelV3 => {
    const model = new KiroACPLanguageModel(modelId, {
      client,
      sessionId: settings.sessionId,
      // Keep unknown windows absent; only v2 usage retains the 1M fallback.
      contextWindow: firstValidWindow(
        overrides?.contextWindow,
        settings.contextWindows?.[modelId],
        settings.contextWindow,
      ),
      // Explicit effort precedence: model override -> per-model setting -> provider.
      effort:
        overrides?.effort ??
        settings.efforts?.[modelId] ??
        settings.effort,
      stall: settings.stall,
      stallListeners,
      getEphemeralClient,
      affinityPrompts,
      affinityStore,
      turns,
      deletion,
    })
    lastModel = model
    observeSubClients(model, active => { if (active) models.add(model); else models.delete(model) })
    return model
  }

  const provider = ((modelId: string, overrides?: KiroACPModelOverrides): LanguageModelV3 => {
    return createModel(modelId, overrides)
  }) as KiroACPProvider

  provider.languageModel = createModel
  provider.cancelTurn = (options) => turns.cancel(options)
  provider.deleteConversation = ({ sessionId }) => deletion.deleteConversation(sessionId)
  provider.onToolCallCancelled = listener => {
    cancellationListeners.add(listener); return () => {
      cancellationListeners.delete(listener)
    }
  }
  provider.onStall = listener => {
    stallListeners.add(listener); return () => {
      stallListeners.delete(listener)
    }
  }

  const shutdown = async (): Promise<void> => {
    const owned = [...models]
    models.clear()
    ended = true
    const clients = [client, ...(ephemeralClient ? [ephemeralClient] : [])]
    clients.forEach(endForGood)
    // A host may exit soon after this call, so every process is told at once.
    const stopped = await Promise.allSettled([
      ...clients.map(client => client.stop()),
      Promise.allSettled(owned.map(model => model.shutdownSubClients())),
    ])
    cancellationListeners.clear()
    stallListeners.clear()
    const failed = stopped.find(result => result.status === "rejected")
    if (failed) throw failed.reason
  }
  let ending: Promise<void> | undefined
  provider.shutdown = () => ending ??= shutdown()

  provider.getClient = (): ACPClient => {
    return client
  }

  provider.getSessionId = (): string | null => {
    return lastModel?.getSessionId() ?? null
  }

  provider.injectContext = async (summary: string): Promise<void> => {
    if (!lastModel) {
      throw new Error("No model instance created yet. Call provider(modelId) first.")
    }
    await lastModel.injectContext(summary)
  }

  provider.getTotalCredits = (): number => {
    return lastModel?.getTotalCredits() ?? 0
  }

  return provider
}

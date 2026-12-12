import { existsSync, readFileSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { readStallHintDetail } from "../../src/kiro-log-hint"
import { check, skip, user, type Harness, type Step } from "./harness"

export interface Case { name: string; prompts: number; description: string; run(harness: Harness): Promise<string> }
const callAlpha = "Call alpha exactly once (load its schema with load_resource if deferred), then reply with only its exact result. Do not retry a failed tool."
const isModeFailure = (error: unknown): boolean => error instanceof Error &&
  ["Kiro did not activate the configured agent mode", "Could not restore the configured agent mode"].includes(error.message)

export const cases: Case[] = [
  { name: "startup", prompts: 0, description: "Initialize and check the requested engine in argv", async run(h) {
    const { init } = await h.getControl()
    check(init?.agentCapabilities && typeof init.agentCapabilities === "object", "Initialize did not advertise capabilities")
    const log = readFileSync(process.env.KIRO_LIVE_ARGV!, "utf8")
    const effective = log.split("\n").filter(line => line.includes("\tacp ")).at(-1)
    check(effective?.includes(`acp --agent-engine ${h.options.engine}`), "Requested engine was not observed in effective launch argv")
    return `Initialized with --agent-engine ${h.options.engine}`
  } },
  { name: "mode", prompts: 0, description: "Check the configured agent mode is active", async run(h) {
    const { provider, session } = await h.getControl()
    check(session.modes?.currentModeId === provider.getClient().getAgentName(), "Configured agent mode is not active")
    return "Session reports this instance's configured agent"
  } },
  { name: "configuration", prompts: 0, description: "Apply model and effort and inspect current values", async run(h) {
    const { provider, session } = await h.getControl(); const client = provider.getClient()
    if (h.options.engine === "v3") await client.setModel(session.sessionId, h.options.model)
    else {
      const changed = await client.executeCommand(session.sessionId, "model", { value: h.options.model })
      check(changed.success && (changed.data as any)?.model?.id === h.options.model, "Model command did not confirm the requested model")
    }
    const effort = await client.setEffort(session.sessionId, h.options.effort)
    check(effort.success, "Effort was not applied")
    const cached = (client as any).sessions.get(session.sessionId)
    if (h.options.engine === "v3") {
      check(cached.configOptions?.find((item: any) => item.id === "model")?.currentValue === h.options.model, "Model currentValue differs from requested model")
      check(cached.configOptions?.find((item: any) => item.id === "effortLevel")?.currentValue === h.options.effort, "Effort currentValue differs from requested effort")
    } else {
      const discovered = await client.requestEffortOptions(session.sessionId)
      check(discovered?.baselineEffort === h.options.effort, "Current effort differs from requested effort")
    }
    return "Model and effort match the runtime's current values"
  } },
  { name: "host-tool", prompts: 1, description: "Host results and own-bridge allow_once permission", async run(h) {
    await h.getBaseline()
    check(h.allowedPermissions >= 2, "Own bridge allow_once permission was not observed for both tools")
    return "Both private host results reached the final answer; only own bridge calls"
  } },
  { name: "parallel", prompts: 1, description: "Two host calls in one step (shares host-tool prompt)", async run(h) {
    await h.getBaseline()
    return "alpha and beta delivered together in one host tool step"
  } },
  { name: "large-result", prompts: 1, description: "Read a marker beyond 20000 characters of tool output", async run(h) {
    const conversation = h.conversation("Call large once. Its archive contains END_MARKER near the end. If a result is paged, use the bridge reader named in its note to read later pages (load its schema if deferred). Reply only with the exact END_MARKER value. Do not use file or shell tools.")
    const first = await h.step(conversation)
    check(first.calls.length === 1 && first.calls[0].toolName === "large", "Expected one large archive tool call")
    const result = await h.turn(conversation, first)
    check(result.text.includes(h.tokens.large), "Marker beyond the first page was not read")
    return h.options.engine === "v3" ? "End marker read from a paged 80k+ result" : "End marker read from an 80k+ result"
  } },
  { name: "steering", prompts: 1, description: "Steer while a host tool result is pending", async run(h) {
    const conversation = h.conversation(callAlpha)
    const first = await h.step(conversation)
    check(first.calls.length === 1, "Expected a pending host tool call")
    h.results(conversation, first)
    conversation.prompt.push(user("Change of plan: after the tool result append STEERED-CHECK to the final reply."))
    const before = h.wire.length
    const result = await h.turn(conversation)
    check(result.text.includes("STEERED-CHECK"), "Mid-tool steering was lost")
    check(h.wire.slice(before).some(frame => frame.method === "_session/steer"), "Steering was not sent while the prompt was active")
    return "Mid-tool steering delivered without another ACP prompt"
  } },
  { name: "cancel-next", prompts: 2, description: "Cancel a pending tool, then run the next tool turn", async run(h) {
    const conversation = h.conversation(callAlpha)
    const first = await h.step(conversation)
    check(first.calls.length === 1, "Expected a host call to cancel")
    const sid = h.promptedSession(conversation)
    check(conversation.provider.cancelTurn({ sessionId: conversation.headers["x-opencode-session-id"] }), "Host cancellation was not registered")
    await h.waitUntil(() => !(conversation.provider.getClient() as any).promptTokens.has(sid))
    h.results(conversation, first, true)
    conversation.prompt.push(user(`The earlier call was interrupted. Start a new tool turn: ${callAlpha}`))
    const second = await h.step(conversation)
    check(second.calls.length === 1, "Next tool turn did not deliver a fresh host call")
    const result = await h.turn(conversation, second)
    check(result.text.includes(h.tokens.alpha), "Next tool turn did not recover after cancel")
    return "Cancellation settled; the next host tool completed"
  } },
  { name: "restart-load", prompts: 2, description: "Restart and load a saved session (shares baseline)", async run(h) {
    const { conversation } = await h.getBaseline()
    const sid = h.promptedSession(conversation)
    await conversation.provider.shutdown()
    const provider = h.provider()
    const restarted = h.conversation("unused", provider, conversation.headers["x-session-affinity"])
    restarted.prompt = [...conversation.prompt, user("Reply with the exact two private tool results from earlier, and nothing else.")]
    const before = h.wire.length
    const result = await h.turn(restarted)
    check(h.wire.slice(before).some(frame => frame.method === "session/load" && frame.params.sessionId === sid), "Saved session was not loaded after restart")
    check(h.promptedSession(restarted) === sid && result.text.includes(h.tokens.alpha) && result.text.includes(h.tokens.beta), "Restart lost its saved session or history")
    return "New client loaded the same saved session and recalled both results"
  } },
  { name: "unknown-replay", prompts: 1, description: "Replay history after an unknown saved session", async run(h) {
    const affinity = `unknown-${randomUUID()}`; const marker = `REPLAY-${randomUUID()}`
    const prefix = [user(`Remember this marker: ${marker}`), { role: "assistant" as const, content: [{ type: "text" as const, text: "I will remember it." }] }]
    const unknown = h.saveUnknown(affinity, prefix)
    const conversation = h.conversation("unused", h.provider(), affinity)
    conversation.prompt = [...prefix, user("Reply only with the exact marker from the first message.")]
    const before = h.wire.length
    const result = await h.turn(conversation)
    const wire = h.wire.slice(before)
    check(wire.some(frame => frame.method === "session/load" && frame.params.sessionId === unknown), "Unknown saved session load was not attempted")
    check(wire.some(frame => frame.method === "session/new") && result.text.includes(marker), "Unknown-session recovery did not replay history")
    return "Unknown load recovered through a new session and escaped history replay"
  } },
  { name: "crash-next", prompts: 2, description: "Kill Kiro mid-answer, then run another prompt", async run(h) {
    const conversation = h.conversation("For this streaming check, ignore the usual preference for a short answer. Write a detailed tutorial of at least 4000 words explaining how rain forms, with examples and ten sections. Begin the tutorial immediately and continue the full long answer. Do not call any tools.")
    const client = conversation.provider.getClient()
    // Bind both steps to one client; provider-level toolless calls otherwise use a different process.
    conversation.model = new h.sdk.KiroACPLanguageModel(h.options.model, { client, effort: h.options.effort, stall: { afterMs: 0 } })
    const describe = (step: Step) => `finish=${step.finish?.finishReason.unified ?? "none"}, tool-calls=${step.calls.length}`
    let textBeforeKill = false
    let settledBeforeKill = false
    let killed = false
    const first = await h.step(conversation, part => {
      if (textBeforeKill || part.type !== "text-delta" || part.delta.length === 0) return
      textBeforeKill = true
      settledBeforeKill = !(client as any).promptTokens.has(h.promptedSession(conversation))
      if (!settledBeforeKill) { h.killClient(client); killed = true }
    }, [])
    const detail = `crash ${describe(first)}`
    check(first.calls.length === 0, `Toolless crash step emitted a host call; ${detail}`)
    if (!textBeforeKill) {
      check(first.errors.length === 0, `Crash step failed before text arrived; ${detail}`)
      skip(`inconclusive: no text before turn end; ${detail}`)
    }
    if (settledBeforeKill) skip(`inconclusive: turn ended before the kill could land; ${detail}`)
    check(killed, `No process kill was issued after text arrived; ${detail}`)
    check(first.errors.length > 0, `Stream ended without an error part after the kill; ${detail}`)
    conversation.prompt.push(user(`The writing task was interrupted. Do not resume it. ${callAlpha}`))
    const second = await h.step(conversation)
    check(second.calls.length === 1, `Next prompt after process death did not call its host tool; ${detail}; next ${describe(second)}`)
    const result = await h.turn(conversation, second)
    check(result.text.includes(h.tokens.alpha), `Next prompt failed after process death; ${detail}; next ${describe(result)}`)
    return `Mid-answer death produced an error; next prompt and tool succeeded; ${detail}; recovery finish=${result.finish?.finishReason.unified ?? "none"}, tool-calls=${second.calls.length}`
  } },
  { name: "agent-deleted", prompts: 1, description: "Delete the own agent file; repair or fail closed", async run(h) {
    const provider = h.provider(); const client = provider.getClient()
    await client.start(); const session = await client.createSession()
    const path = join(h.cwd, ".kiro", "agents", `${client.getAgentName()}.json`)
    check(existsSync(path), "Own generated agent file was not found")
    unlinkSync(path)
    if (h.options.engine === "v2") await client.stop()
    else {
      try { await client.loadSession(session.sessionId) } catch (error) {
        if (!isModeFailure(error)) throw error
      }
    }
    const conversation = h.conversation(callAlpha, provider)
    try {
      const first = await h.step(conversation)
      if (first.errors.length) {
        check(first.errors.every(isModeFailure), "Agent deletion returned an unrelated stream error")
        return "Deleted agent failed closed with a mode error"
      }
      check(first.calls.length === 1, "Repaired session did not deliver its host tool")
      await h.turn(conversation, first)
      check(existsSync(path), "Missing agent was not recreated")
      return "Deleted profile repaired and own mode verified before prompting"
    } catch (error) {
      check(isModeFailure(error), "Agent deletion failed without a verified mode error")
      return "Deleted agent failed closed before prompting"
    }
  } },
  { name: "models", prompts: 0, description: "List models with their runtime effort choices", async run(h) {
    const models = await h.sdk.listModels({ cwd: h.cwd, engine: h.options.engine })
    check(models.length > 0 && models.every(model => typeof model.modelId === "string" && Array.isArray(model.runtimeEfforts)), "Model list or effort arrays are missing")
    check(models.some(model => model.runtimeEfforts.length > 0), "No model advertises effort choices")
    return `${models.length} models; runtime effort choices present`
  } },
  { name: "compact", prompts: 1, description: "Populate and compact a session (compaction may also cost credits)", async run(h) {
    const conversation = h.conversation("Remember the word PELICAN. Reply only READY. Do not call tools.")
    await h.turn(conversation)
    const client = conversation.provider.getClient(), sessionId = h.promptedSession(conversation)
    const result = await client.executeCommand(sessionId, "compact")
    check(result.success, "Compaction operation failed")
    check(h.wire.some(frame => frame.client === client && frame.method === (h.options.engine === "v3" ? "_kiro/session/compact" : "_kiro.dev/commands/execute")), "Compaction used an unexpected method")
    return "Populated session compacted successfully"
  } },
  { name: "clear", prompts: 2, description: "Clear a conversation and verify the next prompt's session and history", async run(h) {
    const marker = `BEFORE-CLEAR-${randomUUID()}`
    const conversation = h.conversation(`Remember ${marker}. Reply only READY. Do not call tools.`)
    await h.turn(conversation)
    const client = conversation.provider.getClient(), previous = h.promptedSession(conversation)
    const result = await client.executeCommand(previous, "clear")
    check(result.success, "Clear operation failed")
    const expected = h.options.engine === "v3" ? result.data?.sessionId : previous
    check(typeof expected === "string", "Clear returned no replacement session ID")
    conversation.prompt.push(user("Reply only CLEAR_OK. Do not call tools."))
    const before = h.wire.length
    await h.turn(conversation)
    const prompt = h.wire.slice(before).find(frame => frame.client === client && frame.method === "session/prompt")
    check(prompt?.params.sessionId === expected, "Next prompt did not use the cleared session")
    check(!JSON.stringify(prompt.params.prompt).includes(marker), "Cleared history was replayed")
    return "Next prompt used the cleared conversation without replaying old history"
  } },
  { name: "context-usage", prompts: 1, description: "Observe real context_usage and compare finish metadata", async run(h) {
    const conversation = h.conversation("Reply only CONTEXT_OK. Do not call tools.")
    const result = await h.turn(conversation)
    const client = conversation.provider.getClient(), sessionId = h.promptedSession(conversation)
    if (h.options.engine === "v2") {
      check(typeof result.finish?.providerMetadata?.kiro?.contextUsagePercentage === "number", "No context usage in finish metadata")
    } else {
      const update = h.updates.filter(frame => frame.client === client && frame.sessionId === sessionId && frame.update?._meta?.kiro?.kind === "context_usage").at(-1)?.update._meta.kiro
      const percentage = update?.contextUsage?.usagePercentage ?? update?.usagePercentage
      check(typeof percentage === "number" && Number.isFinite(percentage), "No finite context_usage notification")
      check(result.finish?.providerMetadata?.kiro?.contextUsagePercentage === percentage, "Finish metadata differs from the last context_usage")
    }
    return "Real context usage reached finish metadata"
  } },
  { name: "stall-hint", prompts: 1, description: "Force a stall notice with max effort; hint needs a real ERROR line", async run(h) {
    const conversation = h.conversation("Work out a careful proof that there are infinitely many primes. Check the proof before answering. Do not call tools.")
    const client = conversation.provider.getClient()
    conversation.model = new h.sdk.KiroACPLanguageModel(h.options.model, { client, effort: "max", stall: { afterMs: 50, live: "reasoning" } })
    const started = Date.now()
    let notice = false, hinted = false
    const result = await h.step(conversation, part => {
      if (part.type === "reasoning-delta" && part.delta.includes("Kiro: no output")) notice = true
      if ((part.type === "text-end" || part.type === "reasoning-end") && typeof (part.providerMetadata?.kiro?.status as any)?.hint === "string") hinted = true
    })
    check(result.errors.length === 0, "Forced stall request failed")
    check(notice, "Low stall threshold did not produce a notice")
    const log = client.getStallLog()
    check(log?.format === (h.options.engine === "v3" ? "jsonl" : "text"), "Unexpected engine stall-log format")
    const hint = await readStallHintDetail(started, log.path, log.format)
    if (!hint) skip("Stall notice observed; hint inconclusive because no qualifying ERROR line exists. No log was modified.")
    check(hinted, "A real ERROR line was available but no hint reached stream metadata")
    return "Forced stall notice and real ERROR hint observed without modifying Kiro's log"
  } },
  { name: "credits", prompts: 1, description: "Check per-turn credits on the finish part", async run(h) {
    if (!h.finished) await h.getBaseline()
    const metadata = h.finished?.finish?.providerMetadata?.kiro as Record<string, unknown> | undefined
    check(typeof metadata?.credits === "number" && Number.isFinite(metadata.credits) && metadata.credits >= 0, "Finish part has no finite per-turn credits")
    return "Finish includes finite nonnegative per-turn credits"
  } },
  { name: "shutdown", prompts: 0, description: "Check processes and generated agent/tools files are gone", async run(h) {
    await h.getControl()
    await h.shutdown()
    await h.waitUntil(() => h.residue().processes === 0)
    const residue = h.residue()
    check(residue.processes === 0 && residue.agents === 0 && residue.tools === 0, `Shutdown residue: ${residue.processes} processes, ${residue.agents} agents, ${residue.tools} tools files`)
    return "No descendant processes, generated agent files, backups, or tools files"
  } },
]

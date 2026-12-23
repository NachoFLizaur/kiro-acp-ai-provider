// Fake kiro-cli for both engines. DYING selects how it ends; the marker file makes only the first prompt fail.
import { spawn } from "node:child_process"
import { appendFileSync, closeSync, existsSync, readFileSync, readSync, writeFileSync, writeSync } from "node:fs"
const { DYING, DYING_MARKER } = process.env, v3 = process.argv.includes("v3")
const out = message => writeSync(1, JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n")
const hang = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
const say = (sessionId, text) => out({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } })
const chunk = Buffer.alloc(1024)
const agent = process.argv.includes("--agent") ? process.argv[process.argv.indexOf("--agent") + 1] : "kiro_default"
const modes = agent === "kiro_default" ? [] : [{ id: agent, name: "Agent",
  description: JSON.parse(readFileSync(`${process.env.KIRO_AGENT_CONFIG_DIR}/${agent}.json`, "utf8")).description }]
let text = "", sessions = 0, sessionId = ""
for (;;) {
  const read = readSync(0, chunk, 0, chunk.length)
  if (!read) { if (["slow", "refuse"].includes(DYING)) hang(); process.exit(0) }
  text += chunk.toString("utf8", 0, read)
  if (text.includes('"session/prompt"') && !existsSync(DYING_MARKER)) {
    writeFileSync(DYING_MARKER, "")
    // Most of the prompt is still in the pipe here.
    if (DYING === "hang") { writeSync(2, "prompt started\n"); hang() }
    if (DYING === "deaf") { closeSync(0); hang() }
    if (DYING === "orphan") writeFileSync(DYING_MARKER, String(spawn("sleep", ["60"], { stdio: ["ignore", "inherit", "inherit"] }).pid))
    const late = DYING === "orphan-errors-late", errors = late || DYING === "orphan-errors"
    if (errors) writeFileSync(DYING_MARKER, String(spawn("sleep", ["60"], { stdio: ["ignore", "ignore", "inherit"] }).pid))
    say(sessionId, "partial")
    // The host sees the end of the output well before the end of the process.
    if (late) { closeSync(1); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100) }
    process.kill(process.pid, "SIGKILL")
  }
  for (let end; (end = text.indexOf("\n")) >= 0;) {
    const { id, method, params } = JSON.parse(text.slice(0, end))
    text = text.slice(end + 1)
    if (method === "initialize") {
      appendFileSync(`${DYING_MARKER}.pids`, `${process.pid}\n`)
      if (DYING === "refuse") { out({ id, error: { code: -32000, message: "no" } }); continue }
      if (DYING === "deaf-start") closeSync(0)
      out({ id, result: { protocolVersion: 1, agentInfo: { name: "kiro-cli", version: "3.13.0" }, agentCapabilities: v3
        ? { loadSession: true, sessionCapabilities: { close: {} }, _meta: { kiro: { strictSessionLoad: true } } } : {} } })
      if (DYING === "deaf-start") hang()
    }
    if (method === "session/new" || method === "session/load") {
      sessionId = params.sessionId ?? `${process.pid}-${++sessions}`
      const mode = params._meta?.kiro?.modeId ?? agent
      if (v3) out({ method: "_kiro/tools/didChange", params: { sessionId, tags: [] } })
      out({ id, result: { sessionId, modes: { currentModeId: mode, availableModes: modes }, models: { currentModelId: "m", availableModels: [{ modelId: "m", name: "M" }] },
        ...(v3 ? { configOptions: [{ id: "mode", currentValue: mode, options: [] },
          { id: "model", currentValue: "m", options: [{ value: "m", name: "M", description: "Model" }] }] } : {}) } })
    }
    if (method === "session/prompt") { say(params.sessionId, "recovered"); out({ id, result: { stopReason: "end_turn" } }) }
    if (method === "session/close" || method.startsWith("_kiro.dev/")) out({ id, result: { success: true } })
  }
}

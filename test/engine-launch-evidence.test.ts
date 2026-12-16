import { expect, test } from "bun:test"
import { EngineLaunchEvidence, documentedEngineRefusal, isUnauthenticatedInitialize } from "../src/engine-startup"

const cases = [
  ["v3", "error: unexpected argument '--agent-engine' found\n", "engine flag rejected"],
  ["v3", "error: invalid value 'v3' for '--agent-engine <AGENT_ENGINE>'\n", "v3 value rejected"],
  ["v3", "error: unexpected argument '--workspace-trust' found\n", "workspace trust rejected"],
  ["v3", "error: invalid value 'untrusted' for '--workspace-trust <TRUST>'\n", "workspace trust rejected"],
  ["v2", "error: invalid value 'v2' for '--agent-engine <AGENT_ENGINE>'\n", "v2 value rejected"],
  ["v2", "error: unexpected argument '--agent-engine' found\n", "engine flag rejected"],
] as const

for (const [engine, stderr, cause] of cases) test(`canonical ${engine} rejection has bounded evidence: ${cause}`, () => {
  const evidence = new EngineLaunchEvidence()
  for (const chunk of [stderr.slice(0, 12), stderr.slice(12)]) evidence.stderr(Buffer.from(chunk))
  evidence.exit(2, null); evidence.close()
  expect(evidence.rejection(engine)).toBe(cause)
})

for (const failure of ["exit 0", "exit 1", "exit 3", "signal", "not closed", "initialized", "spawn error", "overflow", "wrong value", "quoted log", "JSON", "unrelated flag"]) {
  test(`ambiguous evidence does not classify: ${failure}`, () => {
    const evidence = new EngineLaunchEvidence()
    const text = failure === "wrong value" ? "error: invalid value 'v2' for '--agent-engine <ENGINE>'\n" :
      failure === "quoted log" ? "diagnostic: error: unexpected argument '--agent-engine' found\n" :
        failure === "JSON" ? JSON.stringify({ message: "error: unexpected argument '--agent-engine' found" }) :
          failure === "unrelated flag" ? "error: unexpected argument '--model' found\n" : "error: unexpected argument '--agent-engine' found\n"
    evidence.stderr(Buffer.from(text + (failure === "overflow" ? "x".repeat(4096) : "")))
    evidence.exit(failure === "exit 0" ? 0 : failure === "exit 1" ? 1 : failure === "exit 3" ? 3 : 2, failure === "signal" ? "SIGTERM" : null)
    if (failure !== "not closed") evidence.close()
    evidence.initialized = failure === "initialized"
    evidence.failedToSpawn = failure === "spawn error"
    expect(evidence.rejection("v3")).toBeUndefined()
  })
}

test("classification reads only its own launch, including stderr arriving after exit", () => {
  const old = new EngineLaunchEvidence(), current = new EngineLaunchEvidence()
  old.exit(2, null)
  old.stderr(Buffer.from("error: unexpected argument '--agent-engine' found\n")); old.close()
  current.exit(2, null); current.close()
  expect(old.rejection("v3")).toBe("engine flag rejected")
  expect(current.rejection("v3")).toBeUndefined()
})

for (const code of [0, 1, 2]) test(`a closed documented engine refusal does not require argument-parser exit two: ${code}`, () => {
  const evidence = new EngineLaunchEvidence()
  evidence.stderr(Buffer.from("V3 is currently not supported on this system\n"))
  evidence.exit(code, null); evidence.close()
  expect(evidence.unavailable("v3")).toBe("V3 is currently not supported on this system")
  expect(evidence.unavailable("v2")).toBeUndefined()
})

for (const failure of ["open", "signal", "spawn", "initialized", "overflow", "quoted", "login", "loader"])
  test(`documented refusal still requires complete uncontaminated evidence: ${failure}`, () => {
    const evidence = new EngineLaunchEvidence(), cause = "V3 is currently not supported on this system"
    const extra =
      failure === "overflow" ? "x".repeat(4096) : failure === "login" ? "\nNot logged in. Run 'kiro-cli login' first." : failure === "loader" ? "\n/lib/libc.so.6: version `GLIBC_2.29' not found" : ""
    evidence.stderr(Buffer.from((failure === "quoted" ? `diagnostic: ${cause}` : cause) + extra))
    evidence.exit(1, failure === "signal" ? "SIGTERM" : null)
    if (failure !== "open") evidence.close()
    evidence.failedToSpawn = failure === "spawn"
    evidence.initialized = failure === "initialized"
    expect(evidence.unavailable("v3")).toBeUndefined()
  })

test("ACP refusal messages are bounded canonical lines, not arbitrary log quotations", () => {
  const cause = "V3 is currently not supported on this system"
  expect(documentedEngineRefusal("v3", `Error: ${cause}`)).toBe(cause)
  expect(documentedEngineRefusal("v3", JSON.stringify({ message: cause }))).toBeUndefined()
  expect(documentedEngineRefusal("v3", cause + "\n" + "x".repeat(4096))).toBeUndefined()
  expect(documentedEngineRefusal("v3", { message: cause })).toBeUndefined()
})

test("login challenge advertisement alone is not an unauthenticated initialize stub", () => {
  const base = { protocolVersion: 1, agentCapabilities: { loadSession: false, auth: {}, sessionCapabilities: {} }, authMethods: [{ id: "kiro-login" }] }
  expect(isUnauthenticatedInitialize(base)).toBe(true)
  expect(isUnauthenticatedInitialize({ ...base, agentCapabilities: { ...base.agentCapabilities, loadSession: true } })).toBe(false)
  expect(isUnauthenticatedInitialize({ ...base, agentCapabilities: { ...base.agentCapabilities, sessionCapabilities: { close: {} } } })).toBe(false)
  expect(isUnauthenticatedInitialize({ ...base, authMethods: [{ id: "aws-builder-id" }] })).toBe(false)
  expect(isUnauthenticatedInitialize({ ...base, agentCapabilities: { ...base.agentCapabilities, auth: [] } })).toBe(false)
})

for (const prerequisite of ["kiro-cli: /lib/x86_64-linux-gnu/libc.so.6: version `GLIBC_2.39' not found\n", "Not logged in. Run 'kiro-cli login'\n"])
  for (const engine of ["v2", "v3"] as const)
    test(`a prerequisite failure vetoes an exit-2 flag rejection: ${engine} ${prerequisite.slice(0, 12)}`, () => {
      const evidence = new EngineLaunchEvidence()
      evidence.stderr(Buffer.from(prerequisite + "error: unexpected argument '--agent-engine' found\n"))
      evidence.exit(2, null); evidence.close()
      expect(evidence.prerequisiteFailure()).toBe(true)
      expect(evidence.rejection(engine)).toBeUndefined()
    })

import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { readFileSync, readdirSync } from "node:fs"

test("built declarations hide implementation-only client state and accept providers without cancellation hooks", () => {
  const build = spawnSync(process.execPath, ["run", "build"], { cwd: process.cwd(), encoding: "utf8", timeout: 60000 })
  expect({ code: build.status, output: build.status === 0 ? "" : build.stdout + build.stderr }).toEqual({ code: 0, output: "" })
  const declarations = readdirSync("dist").filter(name => /\.d\.(?:ts|cts)$/.test(name)).map(name => readFileSync(`dist/${name}`, "utf8")).join("\n")
  for (const name of [
    "sessionUsable",
    "assertSessionMode",
    "assertSessionAction",
    "assertSessionIdle",
    "bindBridgeGeneration",
    "setClearPrefix",
    "cacheToolsFile",
    "getResidentSession",
    "hasRetiredToolCall",
    "getSessionToolsFilePath",
    "privateSessionCwd",
    "onSessionReplaced",
    "retireLegacyBridge",
    "retireOnRemoval",
    "discardCancelledPrompt",
    "waitForModelOption",
    "getContextWindow",
    "getStallLog",
    "acceptsDocuments",
    "getSessionMedia",
    "setRequestEffort",
    "takeBackEffort",
    "takePromptReports",
    "unreportedTurns",
    "callHost",
    "ConversationDeletion"
  ])
    expect(declarations).not.toMatch(new RegExp(`\\b${name}\\b`))
  const contract = spawnSync(process.execPath, ["node_modules/typescript/bin/tsc", "--noEmit", "-p", "test/published-api/tsconfig.json"], { cwd: process.cwd(), encoding: "utf8", timeout: 30000 })
  expect(contract.stdout + contract.stderr).toBe("")
  expect(contract.status).toBe(0)
}, 90000)

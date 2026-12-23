import { afterAll, beforeAll, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { build } from "esbuild"
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { fileURLToPath } from "node:url"
import { failureFixture } from "./failure-fixtures"

let root = ""
beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "kiro-pipe-")))
  await build({ entryPoints: [fileURLToPath(new URL("../src/index.ts", import.meta.url))], outfile: join(root, "sdk.mjs"),
    bundle: true, platform: "node", format: "esm", target: "es2022", logLevel: "silent" })
})
afterAll(() => {
  // A host that ends early leaves its read-only private directories to the next one.
  spawnSync("chmod", ["-R", "u+w", root])
  rmSync(root, { recursive: true, force: true })
})

/** Runs a real host process, because an unhandled stream error ends the whole process. */
async function host(runtime: string, scenario: string, engine: string, dying: string) {
  const directory = mkdtempSync(join(root, "run-")), bin = join(directory, "bin"), home = join(directory, "home")
  mkdirSync(bin)
  mkdirSync(home)
  copyFileSync(join(root, "sdk.mjs"), join(directory, "sdk.mjs"))
  writeFileSync(join(bin, "kiro-cli"), `#!/bin/sh\nexec node "${fileURLToPath(new URL("helpers/dying-kiro.mjs", import.meta.url))}" "$@"\n`)
  chmodSync(join(bin, "kiro-cli"), 0o700)
  const child = spawn(runtime, [fileURLToPath(new URL("helpers/dying-kiro-host.mjs", import.meta.url)), directory, scenario, engine], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, HOME: home, XDG_DATA_HOME: join(directory, "data"),
      DYING: dying, DYING_MARKER: join(directory, "died") },
  })
  let stdout = "", stderr = ""
  child.stdout.on("data", chunk => { stdout += chunk })
  child.stderr.on("data", chunk => { stderr += chunk })
  const code = await new Promise(resolve => child.once("close", resolve))
  if (dying.startsWith("orphan")) process.kill(Number(readFileSync(join(directory, "died"), "utf8")))
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
  return { ...JSON.parse(stdout), directory }
}

const alive = (pid: number) => { try { return process.kill(pid, 0) } catch { return false } }

for (const [name, runtime] of [["Node", "node"], ["Bun", process.execPath]] as const) {
  for (const engine of ["v2", "default"]) {
    test(`${name}, ${engine}: a kiro-cli that dies while it reads a prompt fails that turn and the next one recovers`, async () => {
      const seen = await host(runtime, "turn", engine, "crash")
      expect(seen.error).toBe("KiroACPConnectionError: Process exited (code=null, signal=SIGKILL) while waiting for session/prompt")
      expect(seen).toMatchObject({ partial: "partial", next: "recovered" })
    }, 20_000)
    test(`${name}, ${engine}: stopping a kiro-cli that hangs while it reads a prompt keeps the host alive`, async () => {
      const seen = await host(runtime, "stop", engine, "hang")
      expect(seen.error).toStartWith("KiroACPConnectionError: ")
      expect(seen.stopped).toBe(true)
    }, 20_000)
    for (const [pipes, dying] of [
      ["output", "orphan"], ["error output", "orphan-errors"], ["error output after its output ended", "orphan-errors-late"]
    ] as const) test(`${name}, ${engine}: a child that keeps the ${pipes} of a dead kiro-cli open holds up neither the turn nor the next start`, async () => {
      const seen = await host(runtime, "turn", engine, dying)
      expect(seen.error).toContain("Process exited (code=null, signal=SIGKILL) while waiting for session/prompt")
      expect(seen).toMatchObject({ partial: "partial", next: "recovered" })
    }, 20_000)
    for (const dying of ["slow", "refuse"])
      test(`${name}, ${engine}: listModels() does not wait for kiro-cli to end, and none outlives the host (${dying})`, async () => {
        const seen = await host(runtime, "models", engine, dying)
        for (const models of seen.models) expect(models).toEqual(dying === "slow" ? ["m"] : expect.stringContaining("no"))
        expect(seen).toMatchObject({ alive: 3, listeners: 1 })
        for (const pid of readFileSync(join(seen.directory, "died.pids"), "utf8").trim().split("\n").map(Number))
          while (alive(pid)) await Bun.sleep(5)
      }, 10_000)
    // Bun reports no error for a small write to a closed pipe, so there only the large prompt is checked.
    for (const dying of name === "Node" ? ["deaf-start", "deaf"] : ["deaf"])
      test(`${name}, ${engine}: a kiro-cli that stops reading but stays alive is ended (${dying})`, async () => {
        const seen = await host(runtime, "prompt", engine, dying)
        expect(seen.error).toStartWith("KiroACPConnectionError: Lost the connection to kiro-cli")
        expect(seen.stopped).toBe(true)
      }, 20_000)
  }
}

test("an error on any pipe leaves the open request to the exit of kiro-cli", async () => {
  const h = failureFixture({ agent: undefined, engine: "v2" })
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession(), kiro = h.processes[0]
    h.handle(message => message.method === "session/prompt")
    const failure = h.client.prompt({ sessionId, prompt: [{ type: "text", text: "hello" }], onUpdate() {} }).catch(error => error)
    for (const pipe of ["stdin", "stdout", "stderr"]) kiro[pipe].emit("error", new Error("broken"))
    expect(h.client.isRunning()).toBe(true)
    kiro.stdout.end()
    kiro.kill()
    expect((await failure).message).toContain("Process exited")
  } finally { await h.dispose() }
})

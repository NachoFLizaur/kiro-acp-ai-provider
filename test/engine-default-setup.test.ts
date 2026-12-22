import { expect, test } from "bun:test"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { legEnvironment } from "../scripts/test-engines"
import * as rootExports from "../src/index"
import * as ipcExports from "../src/ipc"

const root = fileURLToPath(new URL("..", import.meta.url))

test("the additive preload/matrix leave the existing typecheck contract and package entry points unchanged", () => {
  expect(readFileSync(new URL("../bunfig.toml", import.meta.url), "utf8")).toContain('preload = ["./test/setup-kiro-path.ts", "./test/setup/engine-default.ts"]')
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  expect(pkg.scripts.typecheck).toBe("tsc --noEmit && tsc --noEmit -p test/types/tsconfig.json")
  expect(pkg.scripts["test:engines"]).toBe("bun scripts/test-engines.ts")
  expect(Object.keys(pkg.exports)).toEqual([".", "./ipc", "./mcp-bridge"])
  for (const exports of [rootExports, ipcExports]) expect("engineDefaults" in exports).toBe(false)
  expect(statSync(new URL("../scripts/test-engines.ts", import.meta.url)).mode & 0o111).not.toBe(0)
  expect(readFileSync(new URL("./engine-defaults.md", import.meta.url), "utf8")).toContain("Existing startup fixtures use the v2 protocol.")
})

test("the recorded matrix resolves unique test files and has pinned/real legs", () => {
  const result = spawnSync(process.execPath, ["scripts/test-engines.ts", "--list"], { cwd: root, encoding: "utf8" })
  expect(result.status).toBe(0)
  const matrix = JSON.parse(result.stdout)
  expect(matrix.legs).toEqual(["v2", "real"])
  expect(new Set(matrix.files).size).toBe(matrix.files.length)
  for (const path of matrix.files) expect(existsSync(new URL(`../${path}`, import.meta.url))).toBe(true)
})

test.skipIf(process.platform === "win32")("the matrix legs get only absolute PATH entries", () => {
  const env = legEnvironment("real", "/scratch", { PATH: "relative:/usr/bin::.:/bin", HOME: "/home" })
  expect(env).toEqual({ PATH: "/usr/bin:/bin", HOME: "/home", TMPDIR: "/scratch/tmp", XDG_DATA_HOME: "/scratch/xdg", KIRO_ACP_TEST_ENGINE_DEFAULT: "real" })
  expect(legEnvironment("v2", "/scratch", {})).not.toHaveProperty("PATH")
})

test("CI runs the matrix after the pinned suite", () => {
  const steps = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8").match(/(?<=^      - run: ).+$/gm)!
  expect(steps.slice(steps.indexOf("bun test")).slice(0, 2)).toEqual(["bun test", "bun run test:engines"])
})

test("every test file is explicitly selected or has a recorded exclusion", () => {
  const manifest = JSON.parse(readFileSync(new URL("./engine-matrix.json", import.meta.url), "utf8"))
  const walk = (directory: string): string[] => readdirSync(new URL(`../${directory}/`, import.meta.url), { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? walk(`${directory}/${entry.name}`) : entry.name.endsWith(".test.ts") ? [`${directory}/${entry.name}`] : [])
  for (const path of walk("test")) {
    expect(manifest.files.includes(path) || path in manifest.exclusions || Object.keys(manifest.excludedPrefixes ?? {}).some(prefix => path.startsWith(prefix))).toBe(true)
  }
})

for (const mode of ["v2", "real"]) test(`the preload actually executes its ${mode} mode in a separate Bun process`, () => {
  const result = spawnSync(process.execPath, ["test", "test/matrix/default-selection.test.ts"], {
    cwd: root, encoding: "utf8", env: { ...process.env, KIRO_ACP_TEST_ENGINE_DEFAULT: mode }, timeout: 30_000,
  })
  expect({ status: result.status, error: result.error?.message, output: result.status === 0 ? "" : result.stdout + result.stderr }).toEqual({ status: 0, error: undefined, output: "" })
})

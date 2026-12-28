// Transport tests mock child_process, but executable resolution still needs a
// real PATH entry. A nonfunctional fixture also prevents accidental live Kiro.
import { afterAll } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { delimiter, join } from "node:path"
import { tmpdir } from "node:os"

export const bin = mkdtempSync(join(tmpdir(), "kiro-test-path-"))
for (const name of ["kiro-cli", "kiro-cli.cmd", "kiro-cli.exe"]) {
  const path = join(bin, name)
  writeFileSync(path, name.endsWith(".cmd") ? "@exit /b 99\r\n" : "#!/bin/sh\nexit 99\n")
  chmodSync(path, 0o700)
}
// A key in the developer's shell would change what login tests see.
delete process.env.KIRO_API_KEY
process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`
const remove = () => { try { rmSync(bin, { recursive: true, force: true }) } catch { /* test process is exiting */ } }
// Bun emits "exit" only when a test calls process.exit; a run that ends by itself runs afterAll.
afterAll(remove)
process.on("exit", remove)

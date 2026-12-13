import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

test.skipIf(process.platform !== "darwin")("native Node canonical paths exclude differently cased workspace data and PATH (macOS case-insensitive volume only)", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "native-workspace-")))
  try {
    const workspace = join(root, "CaseWorkspace"), alias = join(root, "caseworkspace")
    mkdirSync(workspace)
    if (!existsSync(alias)) { console.info("SKIP: macOS test volume is case-sensitive"); return }
    const entry = join(root, "entry.ts"), output = join(root, "bundle.mjs")
    writeFileSync(entry, ["private-agent", "session-directory", "legacy-agent-cleanup"].map(name => `export * from ${JSON.stringify(join(import.meta.dir, "..", "src", name + ".ts"))}`).join("\n"))
    const build = await Bun.build({ entrypoints: [entry], target: "node" })
    expect(build.success).toBe(true)
    writeFileSync(output, await build.outputs[0]!.text())
    const script = `
      const fs = require('node:fs');
      (async () => {
        const sdk = await import(${JSON.stringify(output)});
        const workspace = ${JSON.stringify(workspace)}, alias = ${JSON.stringify(alias)};
        process.env.XDG_DATA_HOME = alias + '/data';
        const agent = sdk.createPrivateAgent({name:'case-test'}, workspace);
        const profileInside = fs.realpathSync.native(agent.directory).startsWith(workspace + '/'); agent.cleanup();
        const session = sdk.createSessionDirectory(workspace);
        const sessionInside = fs.realpathSync.native(session.directory).startsWith(workspace + '/'); session.cleanup();
        const entries = fs.readdirSync(workspace);
        fs.writeFileSync(workspace + '/node', 'not a runtime'); process.env.PATH = alias;
        let refused = false;
        try { sdk.removalRuntime(workspace, {execPath:'/app',bun:true,electron:false,sea:false}) } catch { refused = true }
        console.log(JSON.stringify({profileInside,sessionInside,entries,refused}));
      })().catch(e => { console.error(e); process.exit(1) });`
    const result = JSON.parse(execFileSync("perl", ["-e", "alarm shift; exec @ARGV", "30", "node", "-e", script], { encoding: "utf8" }))
    expect(result.profileInside).toBe(false)
    expect(result.sessionInside).toBe(false)
    expect(result.entries).toEqual([])
    expect(result.refused).toBe(true)
  } finally {
    // The pre-fix control may leave a read-only private profile under the fixture.
    function writable(path: string) { for (const entry of readdirSync(path, { withFileTypes: true })) if (entry.isDirectory()) { const child = join(path, entry.name); chmodSync(child, 0o700); writable(child) } }
    writable(root); rmSync(root, { recursive: true, force: true })
  }
})

import { expect, test } from "bun:test"
import * as fs from "node:fs"
import { execFile } from "node:child_process"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { spyOn } from "bun:test"
import { prepareDirectory } from "../src/private-directory"

test("a shared parent created by a sibling is verified after EEXIST", () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "parent-race-"))), parent = join(root, "agents")
  const original = fs.mkdirSync
  const mkdir = spyOn(fs, "mkdirSync").mockImplementation(((path: fs.PathLike, options: any) => {
    if (path === parent && !fs.existsSync(parent)) { original(path, options); throw Object.assign(new Error("sibling created parent"), { code: "EEXIST" }) }
    return original(path, options)
  }) as typeof fs.mkdirSync)
  try { expect(prepareDirectory(parent)).toBe(parent) }
  finally { mkdir.mockRestore(); fs.rmSync(root, { recursive: true, force: true }) }
})

test("a transient ENOENT during shared-parent creation is retried", () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "parent-disappeared-"))), parent = join(root, "agents")
  const original = fs.mkdirSync
  let calls = 0
  const mkdir = spyOn(fs, "mkdirSync").mockImplementation(((path: fs.PathLike, options: any) => {
    if (path === parent && calls++ === 0) throw Object.assign(new Error("sibling removed an ancestor"), { code: "ENOENT" })
    return original(path, options)
  }) as typeof fs.mkdirSync)
  try { expect(prepareDirectory(parent)).toBe(parent); expect(calls).toBe(2) }
  finally { mkdir.mockRestore(); fs.rmSync(root, { recursive: true, force: true }) }
})

test("concurrent EEXIST never permits a file in place of a shared parent", () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "parent-file-"))), parent = join(root, "agents")
  const original = fs.mkdirSync
  const mkdir = spyOn(fs, "mkdirSync").mockImplementation(((path: fs.PathLike, options: any) => {
    if (path === parent) { fs.writeFileSync(parent, "keep"); throw Object.assign(new Error("sibling created file"), { code: "EEXIST" }) }
    return original(path, options)
  }) as typeof fs.mkdirSync)
  try { expect(() => prepareDirectory(parent)).toThrow("not a real directory"); expect(fs.readFileSync(parent, "utf8")).toBe("keep") }
  finally { mkdir.mockRestore(); fs.rmSync(root, { recursive: true, force: true }) }
})

for (const fallback of [false, true]) test(`eight processes repeatedly create and tear down profiles/sessions on one ${fallback ? "fallback" : "preferred"} parent`, async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "parallel-private-")))
  try {
    const workspace = join(root, "workspace"), temporary = join(root, "temp"), system = join(root, "system-temp"), ready = join(root, "ready")
    for (const path of [workspace, temporary, system, ready]) fs.mkdirSync(path, { mode: 0o700 })
    const entry = join(root, "entry.ts"), bundle = join(root, "sdk.mjs"), worker = join(root, "worker.mjs")
    fs.writeFileSync(entry, ["private-agent", "session-directory"].map(name => `export * from ${JSON.stringify(join(import.meta.dir, "..", "src", name + ".ts"))}`).join("\n"))
    const build = await Bun.build({ entrypoints: [entry], target: "node" }); expect(build.success).toBe(true)
    fs.writeFileSync(bundle, await build.outputs[0]!.text())
    fs.writeFileSync(worker, `
      import * as fs from 'node:fs'; import {dirname} from 'node:path'; import {setTimeout as sleep} from 'node:timers/promises';
      import {createPrivateAgent,createSessionDirectory} from ${JSON.stringify(bundle)};
      const native=fs.realpathSync.native;
      fs.realpathSync.native=(path,...args)=>native(path==='/tmp'?${JSON.stringify(system)}:path,...args);
      fs.writeFileSync(${JSON.stringify(ready)}+'/'+process.argv[2], 'ready');
      while(fs.readdirSync(${JSON.stringify(ready)}).length < 8) await sleep(2);
      for(let n=0;n<20;n++) {
        const agent=createPrivateAgent({name:'parallel'},${JSON.stringify(workspace)});
        const session=createSessionDirectory(${JSON.stringify(workspace)});
        agent.verify();session.verify();const parents=[dirname(agent.directory),dirname(session.directory)];
        agent.cleanup();session.cleanup();
        for(const parent of parents) if(!fs.existsSync(parent)) throw Error('shared parent removed: '+parent);
      }
      console.log('20 creations/teardowns PASS');
    `)
    const settled = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => new Promise<string>((resolve, reject) => {
      execFile("perl", ["-e", "alarm shift; exec @ARGV", "25", "node", worker, String(i)], {
        env: { ...process.env, TMPDIR: temporary, XDG_DATA_HOME: join(fallback ? workspace : root, "data") }, timeout: 30_000,
      }, (error, stdout, stderr) => error ? reject(new Error(`${error.message}\n${stderr}`)) : resolve(stdout.trim()))
    })))
    expect(settled.map(result => result.status === "fulfilled" ? result.value : result.reason.message)).toEqual(Array(8).fill("20 creations/teardowns PASS"))
  } finally {
    function writable(path: string) { fs.chmodSync(path, 0o700); for (const entry of fs.readdirSync(path, { withFileTypes: true })) if (entry.isDirectory()) writable(join(path, entry.name)) }
    writable(root); fs.rmSync(root, { recursive: true, force: true })
  }
}, 40_000)

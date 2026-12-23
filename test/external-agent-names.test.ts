import { afterEach, expect, spyOn, test } from "bun:test"
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import { join } from "node:path"
import { failureFixture } from "./failure-fixtures"

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
async function fixture(where: string, modes: { id: string; name: string }[]) {
  const h = failureFixture(), home = join(h.cwd, "home"), homedir = spyOn(os, "homedir").mockReturnValue(home)
  cleanups.push(() => h.dispose(), () => homedir.mockRestore())
  const agents = join(where === "workspace" ? h.cwd : home, ".kiro", "agents")
  mkdirSync(agents, { recursive: true })
  h.handle((m, p) => {
    if (m.method !== "session/new") return false
    p.reply(m.id, { sessionId: "session", modes: { currentModeId: "code", availableModes: [p.mode, ...modes] } })
    return true
  })
  await h.client.start()
  return { ...h, agents }
}

for (const where of ["workspace", "global"]) for (const id of ["kiro_default", "kiro_planner", "kiro_guide"]) {
  test(`a ${where} profile named like the built-in ${id} does not block a session`, async () => {
    const h = await fixture(where, [{ id, name: id }])
    writeFileSync(join(h.agents, `${id}.json`), "{}")
    writeFileSync(join(h.agents, "other.json"), JSON.stringify({ name: id }))
    expect((await h.client.createSession()).sessionId).toBe("session")
  })
}

test("a built-in id does not hide a listed external agent name", async () => {
  const h = await fixture("workspace", [{ id: "kiro_default", name: "foreign" }])
  writeFileSync(join(h.agents, "foreign.json"), "{}")
  await expect(h.client.createSession()).rejects.toThrow("unexpected mode ids: kiro_default")
})

for (const where of ["workspace", "global"]) for (const target of ["present", "missing"]) {
  test(`a listed mode from a linked ${where} profile is refused, target ${target}`, async () => {
    const h = await fixture(where, [{ id: "linked", name: "linked" }])
    if (target === "present") writeFileSync(join(h.cwd, "outside.json"), '{"name":"linked"}')
    symlinkSync(join(h.cwd, "outside.json"), join(h.agents, "linked.json"))
    await expect(h.client.createSession()).rejects.toThrow("unexpected mode ids: linked")
    expect(h.client.isRunning()).toBe(false)
  })
}

for (const where of ["workspace", "global"]) for (const path of [".kiro", ".kiro/agents"]) {
  test(`a ${where} ${path} that is a plain file counts as no agents`, async () => {
    const h = await fixture(where, []), root = join(h.agents, "../..")
    rmSync(join(root, path), { recursive: true }); writeFileSync(join(root, path), "")
    expect((await h.client.createSession()).sessionId).toBe("session")
  })
}

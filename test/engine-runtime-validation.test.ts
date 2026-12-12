import { expect, spyOn, test } from "bun:test"
import * as cp from "node:child_process"
import { ACPClient } from "../src/acp-client"
import { listModels } from "../src/kiro-models"

for (const engine of ["V3", "v4", "", null, 3, {}]) test(`unknown engine is rejected before process startup: ${JSON.stringify(engine)}`, async () => {
  const spawn = spyOn(cp, "spawn").mockImplementation(() => { throw new Error("Unexpected spawn") })
  try {
    expect(() => new ACPClient({ cwd: process.cwd(), engine } as any)).toThrow(TypeError)
    await expect(listModels({ engine } as any)).rejects.toBeInstanceOf(TypeError)
    expect(spawn).not.toHaveBeenCalled()
  } finally { spawn.mockRestore() }
})

test("the default and both supported engines remain accepted", () => {
  for (const engine of [undefined, "v2", "v3"] as const) expect(() => new ACPClient({ cwd: process.cwd(), engine })).not.toThrow()
})

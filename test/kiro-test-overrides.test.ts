import { expect, test } from "bun:test"
import { v3Harness } from "./v3-fixtures"

for (const agent of ["code", undefined]) test(`v3 never passes Kiro's test-only loading redirects on, agent: ${agent}`, async () => {
  const names = ["KIRO_TEST_AGENTS_DIR", "KIRO_TEST_SETTINGS_PATH"], previous = names.map(name => process.env[name])
  for (const name of names) process.env[name] = "/host/redirect"
  const h = v3Harness({ agent, env: { KIRO_TEST_AGENTS_DIR: "/option/agents", Kiro_Test_Agents_Dir: "/option/agents", kiro_test_settings_path: "/option/settings", KIRO_TEST_SETTINGS_PATH: "/option/settings", HOST_VALUE: "kept" } })
  try {
    await h.client.start()
    const env = h.spawn.mock.calls[0]![2]!.env!
    expect(Object.keys(env).filter(key => names.includes(key.toUpperCase()))).toEqual([])
    expect(env.HOST_VALUE).toBe("kept")
  } finally {
    names.forEach((name, i) => { if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i] })
    await h.dispose()
  }
})

import { afterEach, expect, spyOn, test } from "bun:test"
import { failureFixture } from "./v3-failure-fixtures"

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn() })
async function setup() {
  const h = failureFixture({ engine: "v3" }); cleanup.push(() => h.dispose())
  await h.client.start(); const session = await h.client.createSession()
  const send = spyOn(h.client as any, "sendResponse").mockImplementation(() => {})
  cleanup.push(() => send.mockRestore())
  const request = { sessionId: session.sessionId, toolCall: { toolCallId: "intervention" },
    _meta: { kiro: { userInputReason: "failure-intervention", toolId: "user_input" } } as Record<string, any>,
    options: [{ optionId: "cancel", kind: "reject_once" }, { optionId: "keep-iterating", kind: "allow_once" }] as any }
  const invoke = () => { (h.client as any).handlePermissionRequest(42, request); return send.mock.calls.at(-1)?.[1] }
  return { h, request, invoke }
}

for (const kind of [undefined, "reject_once", "reject_always"]) test(`owned intervention selects non-allow cancel kind ${String(kind)}`, async () => {
  const { request, invoke } = await setup()
  request.options[0] = { optionId: "cancel", ...(kind ? { kind } : {}) }
  expect(invoke()).toEqual({ outcome: { outcome: "selected", optionId: "cancel" } })
})

test.each(["allow_once", "allow_always", "allow_future", "future"])("interventions never select a granting or unknown cancel kind (%s)", async (kind) => {
  const { request, invoke } = await setup(); request.options[0].kind = kind
  expect(invoke()).toEqual({ outcome: { outcome: "cancelled" } })
})

for (const scenario of ["foreign-session", "failed-mode", "restore-failure", "foreign-tool", "mcp", "legacy-mcp"]) for (const kind of ["allow_once", "reject_once"]) test(`intervention rejects ${scenario} with cancel kind ${kind}`, async () => {
  const { h, request, invoke } = await setup()
  request.options[0].kind = kind
  if (scenario === "foreign-session") request.sessionId = "foreign"
  if (scenario === "failed-mode") (h.client as any).invalidateSession(request.sessionId, new Error("mode"))
  if (scenario === "restore-failure") (h.client as any).invalidateSession(request.sessionId, new Error("restore"))
  if (scenario === "foreign-tool") request._meta.kiro.toolId = "foreign"
  if (scenario === "mcp") request._meta.kiro.mcpTool = { identity: { serverName: "foreign" } }
  if (scenario === "legacy-mcp") request._meta.mcpToolIdentity = { serverName: "foreign" }
  expect(invoke()).toEqual({ outcome: { outcome: "cancelled" } })
})

test.each([null, {}, "cancel", [null], [[]], [{ optionId: "cancel", kind: {} }], [{ optionId: 3 }], [{ optionId: "cancel" }, { optionId: "cancel", kind: "allow_once" }]])("malformed intervention options cancel without throwing (%j)", async (options) => {
  const { request, invoke } = await setup(); request.options = options
  expect(invoke).not.toThrow()
  expect(invoke()).toEqual({ outcome: { outcome: "cancelled" } })
})

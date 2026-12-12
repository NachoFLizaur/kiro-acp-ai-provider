import { expect, spyOn, test } from "bun:test"
import { ACPClient } from "../src/acp-client"
test("v3 failure intervention cannot select an allow option on an unowned session", () => {
  const client = new ACPClient({ cwd: process.cwd(), engine: "v3", agent: "code" })
  const send = spyOn(client as any, "sendResponse").mockImplementation(() => {})
  try {
    ;(client as any).handlePermissionRequest(1, { sessionId: "s", toolCall: { toolCallId: "intervention" }, _meta: { kiro: { userInputReason: "failure-intervention", toolId: "user_input" } }, options: [{ optionId: "cancel", kind: "allow_once" }, { optionId: "keep-iterating", kind: "allow_once" }] })
    expect(send.mock.calls[0][1]).toEqual({ outcome: { outcome: "cancelled" } })
  } finally { send.mockRestore() }
})

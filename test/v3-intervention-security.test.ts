import { expect, mock, test } from "bun:test"
import { permissionFixture } from "./v3-permission-fixtures"

for (const kind of [undefined, "allow_once", "allow_always", "reject_once", "reject_always", "future"]) {
  test(`a native failure intervention cannot become bridge approval: ${String(kind)}`, async () => {
    const policy = mock(() => ({ outcome: { outcome: "selected" as const, optionId: "keep-iterating" } }))
    const h = await permissionFixture({ onPermission: policy })
    try {
      expect(h.decide({ _meta: { kiro: { userInputReason: "failure-intervention", toolId: "user_input" } }, options: [
        { optionId: "cancel", ...(kind === undefined ? {} : { kind }) }, { optionId: "keep-iterating", kind: "allow_once" },
      ] })).toEqual({ outcome: { outcome: "cancelled" } })
      expect(policy).not.toHaveBeenCalled()
      expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toEqual([])
    } finally { await h.dispose() }
  })
}

test("a native question marker cannot borrow even the own bridge identity", async () => {
  const policy = mock(() => ({ outcome: { outcome: "selected" as const, optionId: "accept" } }))
  const h = await permissionFixture({ onPermission: policy })
  try {
    expect(h.decide({ _meta: { kiro: { ...h.request._meta.kiro, userInputReason: "failure-intervention", toolId: "user_input" } } }))
      .toEqual({ outcome: { outcome: "selected", optionId: "reject" } })
    expect(policy).not.toHaveBeenCalled()
  } finally { await h.dispose() }
})

import { expect, test } from "bun:test"
import { v3Engine } from "../src/kiro-engine"
import { permissionFixture } from "./v3-permission-fixtures"

for (const id of ["always-accept", "allow_always", "always-reject", "reject_always", "trust", "future", "cancel"]) {
  test(`unrecognized permission wire id ${id} cannot masquerade as one-time`, () => {
    expect(v3Engine.permissionOptionAllowed?.({ optionId: id, kind: "allow_once" })).toBe(false)
    expect(v3Engine.permissionOptionAllowed?.({ optionId: id, kind: "reject_once" })).toBe(false)
  })
}

for (const [id, kind] of [["accept", "allow_once"], ["allow_once", "allow_once"], ["reject", "reject_once"], ["reject_once", "reject_once"]]) {
  test(`the compatible one-time option ${id}/${kind} is recognized`, () => {
    expect(v3Engine.permissionOptionAllowed?.({ optionId: id, kind })).toBe(true)
    expect(v3Engine.permissionOptionAllowed?.({ optionId: id, kind: "allow_always" })).toBe(false)
    expect(v3Engine.permissionOptionAllowed?.({ optionId: id, kind: "reject_always" })).toBe(false)
  })
}

for (const option of [{ optionId: "accept", kind: "allow_once" }, { optionId: "allow_once", kind: "allow_once" }, { id: "allow_once" }]) {
  test(`the ready own bridge gets the offered one-time option: ${JSON.stringify(option)}`, async () => {
    const h = await permissionFixture()
    try {
      expect(h.decide({ options: [option] })).toEqual({ outcome: { outcome: "selected", optionId: option.optionId ?? option.id } })
      expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toEqual([])
    } finally { await h.dispose() }
  })
}

for (const options of [
  [{ optionId: "always-accept", kind: "allow_always" }],
  [{ optionId: "always-reject", kind: "reject_always" }],
  [{ optionId: "accept", kind: "reject_once" }],
  [{ optionId: "reject", kind: "allow_once" }],
  [{ optionId: "accept" }],
  [{ optionId: "accept", kind: "allow_once" }, { optionId: "accept", kind: "allow_always" }],
  [{ optionId: "accept", id: "always-accept", kind: "allow_once" }],
  [null], [["accept"]], [{ optionId: 1 }], [{ optionId: "accept", kind: {} }], null, {}, "accept",
]) test(`malformed, persistent or ambiguous offers cancel: ${JSON.stringify(options)}`, async () => {
  const h = await permissionFixture()
  try { expect(h.decide({ options })).toEqual({ outcome: { outcome: "cancelled" } }) }
  finally { await h.dispose() }
})

import { expect, test } from "bun:test"
import { KiroACPConnectionError, KiroACPError } from "../src/acp-errors"
import { KiroModeError, v2Engine, v3Engine } from "../src/kiro-engine"

test("load replay policy distinguishes connection loss from unusable saved state", () => {
  const replay = Reflect.get(v3Engine, "canReplayAfterLoad")
  expect(typeof replay).toBe("function")
  for (const error of [new KiroModeError(), new KiroACPError("Record not found", -32000), new KiroACPError("Invalid saved data", -32603), new Error("Unknown failure")]) {
    expect(replay(error)).toBe(true)
  }
  expect(replay(new KiroACPConnectionError("Connection lost"))).toBe(false)
  expect(Reflect.get(v2Engine, "canReplayAfterLoad")(new KiroACPConnectionError("Connection lost"))).toBe(true)
})

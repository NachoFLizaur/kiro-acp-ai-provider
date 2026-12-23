import { expect, test } from "bun:test"
import * as errors from "../src/acp-errors"
import * as client from "../src/acp-client"
import * as root from "../src/index"

test("error exports retain identity, names, payload and inheritance", () => {
  for (const name of ["KiroACPError", "KiroACPConnectionError"] as const) {
    expect(client[name]).toBe(errors[name])
    expect(root[name]).toBe(errors[name])
    const error = new errors[name]("message")
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe(name)
    expect(error.message).toBe("message")
  }
  const data = { reason: "cause" }
  const error = new errors.KiroACPError("message", -1, data)
  expect(error.code).toBe(-1)
  expect(error.data).toBe(data)
})

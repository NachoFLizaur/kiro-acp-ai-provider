import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import ts from "typescript"

test("custom IPC implementations retain a documented cancellation capability", () => {
  const source = readFileSync(new URL("../src/ipc-server.ts", import.meta.url), "utf8")
  const declaration = ts.transpileDeclaration(source, { compilerOptions: { stripInternal: true } }).outputText
  expect(declaration).toContain("Cancel pending calls for a disconnected bridge lane.")
  expect(declaration).toContain("cancelLane?(laneId: string): void")
})

test("model sections do not advertise a removed debounce constant", () => {
  const source = readFileSync(new URL("../src/kiro-acp-model.ts", import.meta.url), "utf8")
  expect(source).not.toContain("Debounce timer duration for batching parallel tool calls")
})

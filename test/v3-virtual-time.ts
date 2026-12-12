import { jest, test as bunTest } from "bun:test"
import { stat } from "node:fs/promises"

async function virtualTime(body: () => unknown): Promise<void> {
  jest.useFakeTimers()
  let done = false, failure: unknown
  const running = Promise.resolve().then(body).catch(error => { failure = error }).finally(() => { done = true })
  try {
    for (let elapsed = 0; !done && elapsed < 10000; elapsed++) {
      await stat(import.meta.filename)
      for (let turn = 0; turn < 20; turn++) await Promise.resolve()
      if (!done) jest.advanceTimersByTime(1)
    }
    if (!done) throw new Error("Virtual timer budget exhausted")
    await running
    if (failure !== undefined) throw failure
  } finally { jest.useRealTimers() }
}

export function virtualTest(name: string, body: () => unknown): void {
  bunTest(name, () => virtualTime(body))
}

virtualTest.each = <T>(rows: readonly T[]) => (name: string, body: (row: T) => unknown): void => {
  for (const row of rows) virtualTest(name.replace("%s", String(row)), () => body(row))
}

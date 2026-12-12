import { expect, mock, spyOn, test } from "bun:test"
import { runPreflight } from "../scripts/live/safety"

test("an already interrupted preflight never starts preparation", async () => {
  const abort = new AbortController(), prepare = mock(async () => "authenticated")
  abort.abort(new Error("interrupted"))
  await expect(runPreflight(prepare, abort.signal)).rejects.toThrow("interrupted")
  expect(prepare).not.toHaveBeenCalled()
})

test("interrupting login rejects before preparation settles and cannot start prompts", async () => {
  const abort = new AbortController(), prompts = mock(() => {})
  let finish!: (value: string) => void
  const auth = new Promise<string>(resolve => { finish = resolve })
  const pending = runPreflight(() => auth, abort.signal).then(prompts, error => error)
  const reason = new Error("interrupted during login")
  abort.abort(reason)
  try {
    expect(await Promise.race([pending, Bun.sleep(50).then(() => "timed out")])).toBe(reason)
  } finally { finish("authenticated"); await pending }
  expect(prompts).not.toHaveBeenCalled()
})

for (const outcome of ["success", "error", "abort"]) test(`preflight removes its cancellation listener after ${outcome}`, async () => {
  const abort = new AbortController(), remove = spyOn(abort.signal, "removeEventListener")
  const failure = new Error("login failed")
  try {
    const pending = runPreflight(async () => { if (outcome === "error") throw failure; return "authenticated" }, abort.signal)
    if (outcome === "abort") abort.abort(failure)
    if (outcome === "success") expect(await pending).toBe("authenticated")
    else await expect(pending).rejects.toBe(failure)
    expect(remove).toHaveBeenCalledTimes(1)
  } finally { remove.mockRestore() }
})

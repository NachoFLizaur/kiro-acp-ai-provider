import { expect, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { replayRequests } from "./helpers/request-replay"
import { sequences } from "./helpers/ordinary-sequences"

// Recorded before missed messages were detected; RECORD_PROMPTS=1 writes the file again.
const path = new URL("./helpers/ordinary-sequences.json", import.meta.url)
const recorded = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {}

for (const engine of ["v2", "v3"] as const) for (const direct of [false, true]) for (const [name, steps] of Object.entries(sequences))
  test(`${engine}: ${name} sends the usual prompts, model without a provider=${direct}`, async () => {
    const { prompts, steered, results } = await replayRequests(engine, steps, { direct }), key = direct ? `${engine} direct` : engine
    const sent = { prompts, steered, finished: results.map(({ parts, error }) => error ?? parts.at(-1)?.type) }
    if (process.env.RECORD_PROMPTS) {
      (recorded[key] ??= {})[name] = sent
      writeFileSync(path, `${JSON.stringify(recorded, null, 1)}\n`)
    }
    expect(sent).toEqual(recorded[key]?.[name])
  }, 20_000)

import { expect, spyOn } from "bun:test"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { ACPFrameReader, ACP_MAX_FRAME_BYTES } from "../src/acp-frame-reader"
import { isolatedTests } from "./v3-contract-process"

const test = isolatedTests(import.meta.url, 30_000)

for (const runtime of [process.execPath, "node"]) for (const [lines, size, writes] of [[2000, 200, 1], [2000, 200, 20], [5000, 200, 50], [20000, 150, 200], [200000, 0, 1]]) {
  test(`${runtime.endsWith("bun") ? "Bun" : "Node"} real pipe preserves ${lines} frames of ${size} bytes across ${writes} writes`, async () => {
    for (let repeat = 0; repeat < 3; repeat++) {
      const script = `const pad='x'.repeat(${size});const per=${lines / writes};for(let w=0;w<${writes};w++){let s='';for(let i=w*per;i<(w+1)*per;i++)s+=JSON.stringify({i,pad})+'\\n';process.stdout.write(s)}`
      const child = spawn(runtime, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] })
      let count = 0, corrupt = 0, outOfOrder = 0, unequal = 0
      const exit = new Promise<number | null>(resolve => child.once("exit", resolve))
      try {
        await new Promise<void>((resolve, reject) => {
          const reader = new ACPFrameReader(child.stdout!, line => {
            try { if (JSON.parse(line).i !== count) outOfOrder++; if (line !== JSON.stringify({ i: count, pad: "x".repeat(size) })) unequal++ } catch { corrupt++ }
            count++
          }, reject, undefined, 64)
          reader.once("close", resolve)
          child.once("error", reject)
        })
        expect(await exit).toBe(0)
        expect({ count, corrupt, outOfOrder, unequal }).toEqual({ count: lines, corrupt: 0, outOfOrder: 0, unequal: 0 })
      } finally { if (child.exitCode === null) child.kill("SIGKILL") }
    }
  })
}

for (const runtime of [process.execPath, "node"]) test(`${runtime.endsWith("bun") ? "Bun" : "Node"} real pipe preserves interleaved large frames, split UTF-8 and the final tail`, async () => {
  const sizes = [32, 65536, 32, 1024 * 1024, 32, ACP_MAX_FRAME_BYTES - 1, 32]
  const make = (i: number, size: number) => { const empty = JSON.stringify({ i, pad: "" }); return JSON.stringify({ i, pad: "x".repeat(size - Buffer.byteLength(empty)) }) }
  const tail = JSON.stringify({ tail: "€🙂漢" }), expected = sizes.map((size, i) => make(i, size)).concat(tail)
  const script = `(async()=>{const sizes=${JSON.stringify(sizes)};for(let i=0;i<sizes.length;i++){const empty=JSON.stringify({i,pad:''});process.stdout.write(JSON.stringify({i,pad:'x'.repeat(sizes[i]-Buffer.byteLength(empty))})+'\\n')}const tail=Buffer.from(${JSON.stringify(tail)});for(let i=0;i<tail.length;i++){process.stdout.write(tail.subarray(i,i+1));await new Promise(setImmediate)}})()`
  const child = spawn(runtime, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] }), got: string[] = []
  const hash = (value: string) => createHash("sha256").update(value).digest("hex")
  const exit = new Promise<number | null>(resolve => child.once("exit", resolve))
  try {
    await new Promise<void>((resolve, reject) => {
      const reader = new ACPFrameReader(child.stdout!, line => { got.push(hash(line)) }, reject, undefined, 64)
      reader.once("close", resolve); child.once("error", reject)
    })
    expect(await exit).toBe(0)
    expect(got).toEqual(expected.map(hash))
  } finally { if (child.exitCode === null) child.kill("SIGKILL") }
})

test("raw child-pipe read-ahead fails cleanly before queued buffers exceed 32 MiB", async () => {
  const child = spawn(process.execPath, ["-e", "process.stdout.write(('x'.repeat(1023)+'\\n').repeat(40*1024))"], { stdio: ["ignore", "pipe", "pipe"] })
  const failures: Error[] = []
  const reader = new ACPFrameReader(child.stdout!, () => {}, error => { failures.push(error); child.kill("SIGTERM") }, undefined, 64)
  const consume = spyOn(reader as any, "consume").mockImplementation(() => {})
  const exit = new Promise<void>(resolve => child.once("close", () => resolve()))
  try {
    await exit
    expect(failures).toHaveLength(1)
    expect(failures[0]?.message).toContain("33554432")
    expect(reader.capacity).toBe(0)
    expect(Reflect.get(reader, "chunks")).toHaveLength(0)
  } finally { consume.mockRestore(); reader.close(); if (child.exitCode === null) child.kill("SIGKILL") }
})

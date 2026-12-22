// Host process for a kiro-cli that goes away. Prints one JSON line with what the host saw.
import { mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
const [directory, scenario, engine] = process.argv.slice(2)
const { ACPClient, createKiroAcp, listModels } = await import(pathToFileURL(join(directory, "sdk.mjs")).href)
// The two waits of the client only cost time here.
const timer = globalThis.setTimeout
if (scenario !== "models") globalThis.setTimeout = (run, ms, ...rest) => timer(run, ms === 1_000 || ms === 12_000 ? 50 : ms, ...rest)
const cwd = join(directory, "workspace")
mkdirSync(cwd)
const options = { cwd, ...(engine === "default" ? {} : { engine }) }, large = "x".repeat(1_000_000)
const seen = {}, failed = error => `${error.name}: ${error.message}`

if (scenario === "turn") {
  const provider = createKiroAcp(options), model = provider("m")
  const turn = async text => {
    const { stream } = await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text }] }] })
    let answer = ""
    for await (const part of stream) {
      if (part.type === "text-delta") answer += part.delta
      if (part.type === "error") throw Object.assign(part.error, { answer })
    }
    return answer
  }
  await turn(large).catch(error => { seen.error = failed(error); seen.partial = error.answer })
  seen.next = await turn("again")
  await provider.shutdown()
} else if (scenario === "models") {
  const listeners = process.listenerCount("exit"), alive = pid => { try { return process.kill(pid, 0) } catch { return false } }
  const list = () => listModels(options).then(models => models.map(model => model.modelId), failed)
  seen.models = [...await Promise.all([list(), list()]), await list()]
  const pids = readFileSync(join(directory, "died.pids"), "utf8").trim().split("\n").map(Number)
  seen.alive = pids.filter(alive).length
  seen.listeners = process.listenerCount("exit") - listeners
} else {
  const client = new ACPClient(options)
  try {
    await client.start()
    const { sessionId } = await client.createSession()
    const prompt = client.prompt({ sessionId, prompt: [{ type: "text", text: large }], onUpdate() {} })
    if (scenario === "stop") {
      while (!client.getStderr().includes("prompt started")) await new Promise(setImmediate)
      void client.stop()
    }
    await prompt
  } catch (error) { seen.error = failed(error) }
  await client.stop()
  seen.stopped = !client.isRunning()
}
console.log(JSON.stringify(seen))

import { defineConfig } from "tsup"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { Plugin } from "esbuild"

// The bridge config must run first: every package bundle needs its embedded fallback.
function embedBridgePlugin(): Plugin {
  return {
    name: "embed-mcp-bridge",
    setup(build) {
      build.onResolve({ filter: /[./]mcp-bridge-source/ }, (args) => ({
        path: args.path,
        namespace: "embed-bridge",
      }))

      build.onLoad({ filter: /.*/, namespace: "embed-bridge" }, () => {
        const bridgePath = join(__dirname, "dist", "mcp-bridge.mjs")
        try {
          const source = readFileSync(bridgePath, "utf-8")
          if (!source.length) throw new Error("bridge file is empty")
          return {
            contents: `export const MCP_BRIDGE_SOURCE = ${JSON.stringify(source)};`,
            loader: "ts",
          }
        } catch (err) {
          return {
            errors: [{ text: `Could not embed ${bridgePath}: ${(err as Error).message}. Run \`tsup --config tsup.bridge.config.ts\` first.` }],
          }
        }
      })
    },
  }
}

export default defineConfig({
  // `src/ipc.ts` is a separate entry: `createIPCServer` must NOT be a root
  // export (it would shadow `createKiroAcp` in opencode's sorted `create*`
  // SDK factory auto-discovery), so it ships on the `./ipc` subpath.
  entry: ["src/index.ts", "src/ipc.ts"],
  format: ["cjs", "esm"],
  dts: { compilerOptions: { stripInternal: true } },
  clean: false,
  sourcemap: true,
  esbuildPlugins: [embedBridgePlugin()],
})

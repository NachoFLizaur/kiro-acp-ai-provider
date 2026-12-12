import { join } from "node:path"

export function isolateSessionStorage(directory: string): () => void {
  const previous = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = join(directory, "data")
  return () => {
    if (previous === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = previous
  }
}

import { createHash } from "node:crypto"
import { closeSync, readFileSync } from "node:fs"
import { MCP_BRIDGE_SOURCE } from "./mcp-bridge-source"
import { openRegularFile } from "./private-filesystem"

export interface EmbeddedBridge {
  bytes: Buffer
  sha256: string
  stub: string
}

let cached: EmbeddedBridge | undefined

/** Verify packaged bytes before import so substituted bridge files cannot execute. */
export function embeddedBridge(): EmbeddedBridge | undefined {
  if (!MCP_BRIDGE_SOURCE) return undefined
  if (cached) return cached
  const bytes = Buffer.from(MCP_BRIDGE_SOURCE)
  const sha256 = createHash("sha256").update(bytes).digest("hex")
  const length = bytes.length
  const stub =
    `import{openSync,closeSync,lstatSync,fstatSync,readSync,constants as c}from'node:fs';import{createHash}from'node:crypto';const p=process.argv[process.argv.indexOf('--tools')-1];let b;try{if(lstatSync(p).isSymbolicLink())throw Error('symbolic link');const f=openSync(p,c.O_RDONLY|(c.O_NOFOLLOW??0)|(c.O_NONBLOCK??0));try{const s=fstatSync(f);if(!s.isFile())throw Error('not a regular file');if(s.size!==${length})throw Error('size mismatch');b=Buffer.alloc(${length}+1);const n=readSync(f,b,0,b.length,0);if(n!==${length})throw Error('size mismatch');if(createHash('sha256').update(b.subarray(0,n)).digest('hex')!=='${sha256}')throw Error('hash mismatch');b=b.subarray(0,n)}finally{closeSync(f)}}catch(e){console.error('MCP bridge verification failed: '+p+': '+(e.code==='ENOENT'?'missing':e.message));process.exit(1)}await import('data:text/javascript;base64,'+b.toString('base64'))`
  cached = { bytes, sha256, stub }
  return cached
}

/** Compare a regular file with the packaged bytes; unreadable files never match. */
export function hasBytes(path: string, bytes: Buffer): boolean {
  try {
    const { fd } = openRegularFile(path, { owned: false })
    try { return readFileSync(fd).equals(bytes) } finally { closeSync(fd) }
  } catch { return false }
}

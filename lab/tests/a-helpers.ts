import 'fake-indexeddb/auto'
import { createStore } from '../src/core/store'
import type { FileSource } from '../src/core/parse'

export function ogg(granule: number, preSkip = 312, extraTail = 0): Uint8Array {
  const page = (granuleV: bigint, body: number[], hdrType: number) => {
    const b = new Uint8Array(27 + 1 + body.length)
    b.set([0x4f, 0x67, 0x67, 0x53, 0, hdrType]); new DataView(b.buffer).setBigUint64(6, granuleV, true)
    b[26] = 1; b[27] = body.length; b.set(body, 28)
    return b
  }
  const head = [0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64, 1, 1, preSkip & 255, preSkip >> 8, 0x80, 0x3e, 0, 0, 0, 0, 0]
  const parts = [page(0n, head, 2), page(BigInt(granule), new Array(50).fill(7), 4)]
  if (extraTail) parts.push(page(0xffffffffffffffffn, new Array(200).fill(1), 0).subarray(0, extraTail)) // truncated page
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0))
  let o = 0
  for (const p of parts) { out.set(p, o); o += p.length }
  return out
}
export const mem = (files: Record<string, string | Uint8Array>): FileSource => ({
  files: Object.entries(files).map(([name, v]) => ({ name, size: typeof v === 'string' ? v.length : v.length })),
  blob: async (n) => new Blob([files[n] as BlobPart]),
})
let n = 0
export const newStore = () => createStore('t' + n++ + Math.random().toString(36).slice(2))

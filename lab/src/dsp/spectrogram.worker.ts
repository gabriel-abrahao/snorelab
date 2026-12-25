import { computeColumns, type SpecParams } from './spectrogram'

export interface TileReq { id: number; pcm: Float32Array; offset: number; cols: number; params: SpecParams }
export interface TileRes { id: number; q?: Uint8Array; error?: string }

self.onmessage = (e: MessageEvent<TileReq>) => {
  const { id, pcm, offset, cols, params } = e.data
  try {
    const q = computeColumns(pcm, offset, cols, params)
    ;(self as unknown as Worker).postMessage({ id, q } satisfies TileRes, [q.buffer])
  } catch (err) { (self as unknown as Worker).postMessage({ id, error: String(err) } satisfies TileRes) }
}

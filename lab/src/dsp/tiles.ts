import { TILE_COLS, type SpecParams, type TileSpec } from './spectrogram'
import type { TileReq, TileRes } from './spectrogram.worker'

export interface Tile { q: Uint8Array; cols: number; rows: number; t0: number; spanMs: number }
export interface TileKey { src: string; spec: TileSpec; fft: number; scale: SpecParams['scale']; fMin: number; fMax: number; rows: number; index: number }
export const keyString = (k: TileKey) => `${k.src}|${k.spec.level}|${k.fft}|${k.scale}|${k.fMin}|${k.fMax}|${k.rows}|${k.index}`

/** Computes spectrogram tiles in workers. Tiles are cached (LRU) and requests that are no longer wanted are skipped. */
export class TileEngine {
  private workers: Worker[] = []
  private busy = new Set<Worker>()
  private cache = new Map<string, Tile>()
  private inflight = new Map<string, Promise<Tile | null>>()
  private queue: { key: string; run: () => Promise<Tile | null>; res: (t: Tile | null) => void }[] = []
  private wanted = new Set<string>()
  private active = 0
  private nextId = 1
  constructor(private readonly size = Math.max(1, Math.min(3, (navigator.hardwareConcurrency || 2) - 1)), private readonly limit = 160) {}

  peek(k: TileKey): Tile | undefined {
    const s = keyString(k), t = this.cache.get(s)
    if (t) { this.cache.delete(s); this.cache.set(s, t) }
    return t
  }
  setWanted(keys: TileKey[]): void { this.wanted = new Set(keys.map(keyString)) }
  clear(): void { this.cache.clear() }

  /** `read(startMs, endMs)` returns 16 kHz PCM for that wall-clock range. Resolves null when dropped as unwanted. */
  get(k: TileKey, params: SpecParams, origin: number, read: (a: number, b: number) => Promise<Float32Array>): Promise<Tile | null> {
    const s = keyString(k), hit = this.peek(k)
    if (hit) return Promise.resolve(hit)
    const going = this.inflight.get(s)
    if (going) return going
    const p = new Promise<Tile | null>((res) => {
      this.queue.push({ key: s, res, run: async () => {
        const t0 = origin + k.index * k.spec.tileMs
        const padMs = Math.ceil(k.fft / 32) + 1
        const pcm = await read(t0 - padMs, t0 + k.spec.tileMs + padMs)
        const q = await this.work({ pcm: pcm.slice(), offset: padMs * 16, cols: TILE_COLS, params })
        return { q, cols: TILE_COLS, rows: params.rows, t0, spanMs: k.spec.tileMs }
      } })
      this.pump()
    }).then((t) => {
      this.inflight.delete(s)
      if (t) { this.cache.set(s, t); while (this.cache.size > this.limit) this.cache.delete(this.cache.keys().next().value as string) }
      return t
    })
    this.inflight.set(s, p)
    return p
  }

  private pump(): void {
    while (this.active < this.size && this.queue.length) {
      // newest wanted request first: that is what the user is looking at now
      let i = this.queue.length - 1
      while (i >= 0 && !this.wanted.has(this.queue[i].key)) { this.queue[i].res(null); this.queue.splice(i, 1); i-- }
      if (i < 0) return
      const job = this.queue.splice(i, 1)[0]
      this.active++
      job.run().then(job.res, (e) => { console.warn('tile failed', e); job.res(null) }).finally(() => { this.active--; this.pump() })
    }
  }

  private work(r: Omit<TileReq, 'id'>): Promise<Uint8Array> {
    let w = this.workers.find((x) => !this.busy.has(x))
    if (!w && this.workers.length < this.size) {
      w = new Worker(new URL('./spectrogram.worker.ts', import.meta.url), { type: 'module' })
      this.workers.push(w)
    }
    const worker = w ?? this.workers[0]
    this.busy.add(worker)
    const id = this.nextId++
    return new Promise((res, rej) => {
      const on = (e: MessageEvent<TileRes>) => {
        if (e.data.id !== id) return
        worker.removeEventListener('message', on)
        this.busy.delete(worker)
        e.data.q ? res(e.data.q) : rej(new Error(e.data.error))
      }
      worker.addEventListener('message', on)
      worker.postMessage({ ...r, id }, [r.pcm.buffer])
    })
  }
  dispose(): void { this.workers.forEach((w) => w.terminate()); this.workers = [] }
}

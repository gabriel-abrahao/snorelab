import { decodeFile } from '../core/audio'
import { SAMPLE_RATE, type LevelRow, type Night, type OnProgress } from '../types'
import { FRAME_SAMPLES } from './gate'

/** 100 ms frame levels of a night, concatenated. Frame i of a segment starts at startMs + (i - from) * 100. */
export interface Seg { startMs: number; from: number; n: number }
export interface FrameSet { levels: Int16Array; segs: Seg[]; approx: boolean }
export const FRAME_MS = 100

export function frameStartMs(fs: FrameSet, i: number): number {
  let lo = 0, hi = fs.segs.length - 1
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (fs.segs[m].from <= i) lo = m; else hi = m - 1 }
  const s = fs.segs[lo]
  return s ? s.startMs + (i - s.from) * FRAME_MS : 0
}

/** Approximate frames from the per-second log: ten equal frames per second row. */
export function fromLevelRows(rows: LevelRow[]): FrameSet {
  const segs: Seg[] = []
  const levels = new Int16Array(rows.length * 10)
  let n = 0
  for (let r = 0; r < rows.length; r++) {
    const start = rows[r].t - 1000, prev = segs[segs.length - 1]
    if (!prev || Math.abs(start - (prev.startMs + prev.n * FRAME_MS)) > 1500) segs.push({ startMs: start, from: n, n: 0 })
    const v = Math.max(-1200, Math.min(0, Math.round(rows[r].rms * 10)))
    levels.fill(v, n, n + 10); n += 10; segs[segs.length - 1].n += 10
  }
  return { levels: levels.subarray(0, n), segs, approx: true }
}

let worker: Worker | null = null
let nextId = 1
function levelsInWorker(pcm: Float32Array): Promise<Int16Array> {
  worker ??= new Worker(new URL('./frames.worker.ts', import.meta.url), { type: 'module' })
  const w = worker, id = nextId++
  return new Promise((res, rej) => {
    const on = (e: MessageEvent<{ id: number; levels: Int16Array }>) => { if (e.data.id === id) { w.removeEventListener('message', on); res(e.data.levels) } }
    w.addEventListener('message', on); w.addEventListener('error', rej, { once: true })
    w.postMessage({ id, pcm }, [pcm.buffer])
  })
}

const memo = new Map<string, FrameSet>()
/** Levels of every frame of the audio, computed once per night version (worker) and cached. */
export async function computeFrames(night: Night, rows: LevelRow[], on?: OnProgress): Promise<FrameSet> {
  const key = night.id + '@' + night.updatedAt
  const hit = memo.get(key) ?? (await loadCached(key))
  if (hit) { memo.set(key, hit); return hit }
  const spans = [...night.spans].sort((a, b) => a.startMs - b.startMs)
  if (!spans.length) return fromLevelRows(rows)
  try {
    const parts: Int16Array[] = [], segs: Seg[] = []
    let n = 0
    for (let i = 0; i < spans.length; i++) {
      const sp = spans[i]
      on?.({ done: i, total: spans.length, note: `Decoding ${sp.file}` })
      const pcm = await decodeFile(night, sp.file)
      const part = await levelsInWorker(pcm.slice(sp.offsetSamples, sp.offsetSamples + Math.floor(sp.samples / FRAME_SAMPLES) * FRAME_SAMPLES))
      parts.push(part); segs.push({ startMs: sp.startMs, from: n, n: part.length }); n += part.length
    }
    const levels = new Int16Array(n)
    let o = 0
    for (const p of parts) { levels.set(p, o); o += p.length }
    const fs: FrameSet = { levels, segs, approx: false }
    memo.set(key, fs); void saveCached(key, fs)
    return fs
  } catch (e) {
    console.warn('Could not decode audio, using the level log', e)
    return fromLevelRows(rows)
  }
}

const CACHE = 'snorelab-cache'
const cacheUrl = (key: string) => 'https://frames.snorelab.invalid/' + encodeURIComponent(key)
async function loadCached(key: string): Promise<FrameSet | undefined> {
  try {
    const r = await (await caches.open(CACHE)).match(cacheUrl(key))
    if (!r) return undefined
    const segs = JSON.parse(decodeURIComponent(r.headers.get('x-segs') ?? '[]')) as Seg[]
    return { levels: new Int16Array(await r.arrayBuffer()), segs, approx: false }
  } catch { return undefined }
}
async function saveCached(key: string, fs: FrameSet): Promise<void> {
  try {
    const c = await caches.open(CACHE)
    for (const k of await c.keys()) if (k.url.includes(encodeURIComponent(key.split('@')[0] + '@'))) await c.delete(k)
    await c.put(cacheUrl(key), new Response(fs.levels.slice().buffer, { headers: { 'x-segs': encodeURIComponent(JSON.stringify(fs.segs)) } }))
  } catch { /* cache is optional */ }
}

// ---------- statistics ----------
export interface GateStats { total: number; kept: number; percentKept: number; keptSeconds: number; totalSeconds: number; cuts: number; longestDropS: number; mbPer8h: number; mbThisNight: number }
export const OPUS_BYTES_PER_S = 22000 / 8
export function gateStats(keep: Uint8Array): GateStats {
  const n = keep.length
  let kept = 0, cuts = 0, run = 0, longest = 0
  for (let i = 0; i < n; i++) {
    if (keep[i]) { kept++; if (run) { cuts++; longest = Math.max(longest, run); run = 0 } } else run++
  }
  if (run) { cuts++; longest = Math.max(longest, run) }
  const frac = n ? kept / n : 0
  return { total: n, kept, percentKept: frac * 100, keptSeconds: kept / 10, totalSeconds: n / 10, cuts, longestDropS: longest / 10, mbPer8h: (frac * 8 * 3600 * OPUS_BYTES_PER_S) / 1e6, mbThisNight: (kept / 10) * OPUS_BYTES_PER_S / 1e6 }
}

/** Wall-clock ranges of frames where keep equals `want` (1 = kept, 0 = dropped). */
export function maskRanges(fs: FrameSet, keep: Uint8Array, want: 0 | 1): [number, number][] {
  const out: [number, number][] = []
  for (const s of fs.segs) {
    let a = -1
    for (let i = s.from; i <= s.from + s.n; i++) {
      const on = i < s.from + s.n && keep[i] === want
      if (on && a < 0) a = i
      if (!on && a >= 0) {
        const t0 = s.startMs + (a - s.from) * FRAME_MS, t1 = s.startMs + (i - s.from) * FRAME_MS, last = out[out.length - 1]
        if (last && t0 <= last[1] + 1) last[1] = t1; else out.push([t0, t1])
        a = -1
      }
    }
  }
  return out
}

/** Prefix sums of dropped frames, so any time range can be asked about quickly. */
export function droppedPrefix(keep: Uint8Array): Uint32Array {
  const c = new Uint32Array(keep.length + 1)
  for (let i = 0; i < keep.length; i++) c[i + 1] = c[i] + (keep[i] ? 0 : 1)
  return c
}
/** Frames of [a, b) that fall in audio, and how many of them are dropped. */
export function lossIn(fs: FrameSet, cum: Uint32Array, a: number, b: number): { frames: number; dropped: number } {
  let frames = 0, dropped = 0
  for (const s of fs.segs) {
    const s0 = s.startMs, s1 = s0 + s.n * FRAME_MS
    if (s1 <= a || s0 >= b) continue
    const f0 = Math.max(0, Math.floor((Math.max(a, s0) - s0) / FRAME_MS)), f1 = Math.min(s.n, Math.ceil((Math.min(b, s1) - s0) / FRAME_MS))
    if (f1 > f0) { frames += f1 - f0; dropped += cum[s.from + f1] - cum[s.from + f0] }
  }
  return { frames, dropped }
}
export const samplesToFrames = (samples: number) => Math.floor(samples / (SAMPLE_RATE / 10))

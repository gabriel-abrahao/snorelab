import type { Analysis, Label, LevelRow } from '../src/types'

export function rng(seed: number) {
  let a = seed >>> 0
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
}
export const gauss = (r: () => number) => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r())

export const HOP_MS = 480
/** Windows every 480 ms from t0 for `seconds`, skipping the given [from, to) ms ranges. */
export function starts(t0: number, seconds: number, skip: [number, number][] = []): number[] {
  const out: number[] = []
  for (let t = t0; t < t0 + seconds * 1000; t += HOP_MS) if (!skip.some(([a, b]) => t >= a && t < b)) out.push(t)
  return out
}
export function analysis(nightId: string, st: number[], emb?: (i: number) => Float32Array): Analysis {
  const n = st.length, e = new Float32Array(n * 1024)
  if (emb) for (let i = 0; i < n; i++) e.set(emb(i), i * 1024)
  return { nightId, preprocess: { targetRmsDb: -25, maxGainDb: 40 }, startMs: Float64Array.from(st), rmsDb: new Float32Array(n), scores: new Float32Array(n * 7), embeddings: e }
}
export const label = (nightId: string, cls: string, startMs: number, endMs: number, extra: Partial<Label> = {}): Label =>
  ({ id: `${cls}-${startMs}-${extra.negative ? 'n' : 'p'}`, nightId, startMs, endMs, cls, source: 'user', updatedAt: 1, ...extra })
export function levels(t0: number, seconds: number, f: (t: number) => number): LevelRow[] {
  return Array.from({ length: seconds }, (_, i) => { const t = t0 + (i + 1) * 1000; const rms = f(t); return { t, rms, peak: rms + 8 } })
}

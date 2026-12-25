import { HOP_SAMPLES, WINDOW_SAMPLES } from '../types'
import type { AudioSpan, Preprocess } from '../types'

/**
 * Memory: embeddings are 1024 floats (4 KB) per window. At the normal 0.48 s hop a night of up to
 * MAX_WINDOWS windows (about 3.2 h of audio, 98 MB) is kept as is. Longer nights use a 0.96 s hop
 * (8 h = 30k windows = 123 MB). Window i still starts at startMs[i], so readers do not care about the hop.
 */
export const MAX_WINDOWS = 24000
export const LONG_HOP_SAMPLES = 15360

export const windowsIn = (samples: number, hop: number) => samples < WINDOW_SAMPLES ? 0 : Math.floor((samples - WINDOW_SAMPLES) / hop) + 1

export function chooseHop(spans: Pick<AudioSpan, 'samples'>[]): number {
  const n = spans.reduce((s, sp) => s + windowsIn(sp.samples, HOP_SAMPLES), 0)
  return n > MAX_WINDOWS ? LONG_HOP_SAMPLES : HOP_SAMPLES
}

/** Applies the gain in place, with clipping to -1..1. Returns the window level before gain and the gain used. */
export function applyGain(w: Float32Array, p: Preprocess): { rmsDb: number; gainDb: number } {
  let s = 0
  for (let i = 0; i < w.length; i++) s += w[i] * w[i]
  const rmsDb = 20 * Math.log10(Math.max(Math.sqrt(s / w.length), 1e-9))
  const gainDb = p.targetRmsDb == null ? 0 : Math.min(p.targetRmsDb - rmsDb, p.maxGainDb)
  if (gainDb !== 0) {
    const g = Math.pow(10, gainDb / 20)
    for (let i = 0; i < w.length; i++) { const v = w[i] * g; w[i] = v > 1 ? 1 : v < -1 ? -1 : v }
  }
  return { rmsDb, gainDb }
}

export const samePreprocess = (a: Preprocess, b: Preprocess) => a.targetRmsDb === b.targetRmsDb && (a.targetRmsDb == null || a.maxGainDb === b.maxGainDb)

import { SAMPLE_RATE, type GateParams } from '../types'

export const FRAME_SAMPLES = SAMPLE_RATE / 10
const FRAMES_PER_S = 10
const MIN_LEVEL = -1200 // tenths of dBFS
const WARMUP_FRAMES = 100

export const DEFAULT_GATE: GateParams = {
  mode: 'relative', thresholdDb: 8, hysteresisDb: 3, floorPercentile: 10, floorWindowS: 120,
  minActiveMs: 200, preRollS: 2, postRollS: 5, minGapS: 15,
}

const round = (x: number) => Math.floor(x + 0.5)

/** RMS of samples in -1..1, as integer tenths of dBFS in [-1200, 0]. */
export function frameLevel(rms: number): number {
  const db = round(200 * Math.log10(Math.max(rms, 1e-6)))
  return Math.min(0, Math.max(MIN_LEVEL, db))
}

/** Levels of all complete 100 ms frames. */
export function frameLevels(pcm: Float32Array): Int16Array {
  const out = new Int16Array(Math.floor(pcm.length / FRAME_SAMPLES))
  for (let i = 0; i < out.length; i++) {
    let sum = 0
    for (let j = i * FRAME_SAMPLES, e = j + FRAME_SAMPLES; j < e; j++) sum += pcm[j] * pcm[j]
    out[i] = frameLevel(Math.sqrt(sum / FRAME_SAMPLES))
  }
  return out
}

export interface GateResult {
  keep: Uint8Array // 1 = frame is kept
  openAt: Int16Array // opening threshold per frame, tenths of dBFS
}

/**
 * Decides which frames to keep. Only looks back, apart from pre-roll, so a recorder can run it live
 * with a buffer of preRoll + minGap + minActive frames.
 *
 * 1. Opening threshold: absolute, or rolling floor + thresholdDb. The floor is the nearest-rank
 *    percentile of the last floorWindowS of frames, current one included. In relative mode the first
 *    10 s count as active because the floor is not known yet.
 * 2. Closed -> open when minActiveMs of consecutive frames are >= the opening threshold; the active run
 *    starts at the first of them. Open -> closed at the first frame < opening threshold - hysteresis.
 * 3. Runs grow by preRoll and postRoll. Dropped gaps shorter than minGap (also at either end) are kept.
 */
export function runGate(levels: Int16Array, p: GateParams): GateResult {
  const n = levels.length
  const keep = new Uint8Array(n)
  const openAt = new Int16Array(n)
  const thr = round(p.thresholdDb * 10)
  const hyst = round(p.hysteresisDb * 10)
  const win = Math.max(1, round(p.floorWindowS * FRAMES_PER_S))
  const need = Math.max(1, round(p.minActiveMs / 100))
  const pre = round(p.preRollS * FRAMES_PER_S)
  const post = round(p.postRollS * FRAMES_PER_S)
  const minGap = round(p.minGapS * FRAMES_PER_S)
  const hist = new Int32Array(-MIN_LEVEL + 1)
  let open = false
  let above = 0
  let keptTo = 0 // every frame before this one is decided
  const keepRange = (from: number, to: number) => {
    from = Math.max(from, keptTo)
    if (from - keptTo < minGap) from = keptTo
    keep.fill(1, from, Math.min(to, n))
    keptTo = Math.max(keptTo, Math.min(to, n))
  }
  for (let i = 0; i < n; i++) {
    const v = levels[i]
    let on = thr
    if (p.mode === 'relative') {
      hist[v - MIN_LEVEL]++
      if (i >= win) hist[levels[i - win] - MIN_LEVEL]--
      const count = Math.min(i + 1, win)
      const rank = Math.max(1, Math.ceil((p.floorPercentile * count) / 100))
      let bin = 0
      for (let seen = hist[0]; seen < rank; seen += hist[bin]) bin++
      on = bin + MIN_LEVEL + thr
    }
    openAt[i] = on
    const warm = p.mode === 'relative' && i < WARMUP_FRAMES
    above = v >= on || warm ? above + 1 : 0
    if (open) open = v >= on - hyst || warm
    if (!open && above >= need) open = true
    if (open) keepRange(i - (above >= need ? above - 1 : 0) - pre, i + 1 + post)
  }
  if (n - keptTo < minGap) keep.fill(1, keptTo, n)
  return { keep, openAt }
}

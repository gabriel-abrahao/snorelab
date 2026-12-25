import { DEFAULT_GATE, type GateResult } from './gate'
import type { GateParams } from '../types'

export { DEFAULT_GATE }
const FRAMES_PER_S = 10
const MIN_LEVEL = -1200
const WARMUP_FRAMES = 100
const round = (x: number) => Math.floor(x + 0.5)

/**
 * Same result as runGate in gate.ts (a test compares them on random input), but the rolling percentile moves a
 * cursor over the histogram instead of scanning it from the bottom each frame. That makes 8 hours run in tens of
 * milliseconds, which is what slider-driven tuning needs. gate.ts stays the reference.
 */
export function runGateFast(levels: Int16Array, p: GateParams): GateResult {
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
  let cursor = 0, cum = 0 // cum = number of values in bins 0..cursor
  let open = false
  let above = 0
  let keptTo = 0
  const keepRange = (from: number, to: number) => {
    from = Math.max(from, keptTo)
    if (from - keptTo < minGap) from = keptTo
    keep.fill(1, from, Math.min(to, n))
    keptTo = Math.max(keptTo, Math.min(to, n))
  }
  const relative = p.mode === 'relative'
  for (let i = 0; i < n; i++) {
    const v = levels[i]
    let on = thr
    if (relative) {
      const b = v - MIN_LEVEL
      hist[b]++
      if (b <= cursor) cum++
      if (i >= win) { const o = levels[i - win] - MIN_LEVEL; hist[o]--; if (o <= cursor) cum-- }
      const count = Math.min(i + 1, win)
      const rank = Math.max(1, Math.ceil((p.floorPercentile * count) / 100))
      while (cum < rank) cum += hist[++cursor]
      while (cursor > 0 && cum - hist[cursor] >= rank) cum -= hist[cursor--]
      on = cursor + MIN_LEVEL + thr
    }
    openAt[i] = on
    const warm = relative && i < WARMUP_FRAMES
    above = v >= on || warm ? above + 1 : 0
    if (open) open = v >= on - hyst || warm
    if (!open && above >= need) open = true
    if (open) keepRange(i - (above >= need ? above - 1 : 0) - pre, i + 1 + post)
  }
  if (n - keptTo < minGap) keep.fill(1, keptTo, n)
  return { keep, openAt }
}

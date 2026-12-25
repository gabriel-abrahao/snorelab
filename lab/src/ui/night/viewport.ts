export interface View { t0: number; t1: number }
export const MIN_SPAN = 250
export const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x))

export function clampView(v: View, lo: number, hi: number): View {
  const full = Math.max(MIN_SPAN, hi - lo)
  const span = clamp(v.t1 - v.t0, MIN_SPAN, full)
  const t0 = clamp(v.t0, lo, Math.max(lo, hi - span))
  return { t0, t1: t0 + span }
}
export function zoomAt(v: View, anchor: number, factor: number, lo: number, hi: number): View {
  return clampView({ t0: anchor - (anchor - v.t0) * factor, t1: anchor + (v.t1 - anchor) * factor }, lo, hi)
}
export function panBy(v: View, dt: number, lo: number, hi: number): View { return clampView({ t0: v.t0 + dt, t1: v.t1 + dt }, lo, hi) }
export function centerOn(v: View, t: number, lo: number, hi: number): View { const h = (v.t1 - v.t0) / 2; return clampView({ t0: t - h, t1: t + h }, lo, hi) }
/** View that shows [a, b] with a margin, but at least the current span when the range is short. */
export function fitRange(v: View, a: number, b: number, lo: number, hi: number): View {
  const span = Math.max(v.t1 - v.t0, (b - a) * 1.6), c = (a + b) / 2
  return clampView({ t0: c - span / 2, t1: c + span / 2 }, lo, hi)
}
export const tToX = (t: number, v: View, w: number) => ((t - v.t0) / (v.t1 - v.t0)) * w
export const xToT = (x: number, v: View, w: number) => v.t0 + (x / w) * (v.t1 - v.t0)

const STEPS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000, 300000, 600000, 900000, 1800000, 3600000, 7200000]
export function tickStep(span: number, target: number): number {
  const want = span / Math.max(1, target)
  return STEPS.find((s) => s >= want) ?? STEPS[STEPS.length - 1]
}
/** Ticks aligned to local clock time. */
export function timeTicks(v: View, target: number): { t: number; major: boolean }[] {
  const step = tickStep(v.t1 - v.t0, target), tz = -new Date(v.t0).getTimezoneOffset() * 60000
  const out: { t: number; major: boolean }[] = []
  const major = step >= 1000 ? step * (step >= 3600000 ? 1 : 5) : step * 5
  for (let t = Math.ceil((v.t0 + tz) / step) * step - tz; t <= v.t1 && out.length < 400; t += step) out.push({ t, major: Math.round(t + tz) % major === 0 })
  return out
}
export function freqTicks(scale: 'linear' | 'mel' | 'log', lo: number, hi: number): number[] {
  const all = [50, 100, 200, 300, 500, 700, 1000, 1500, 2000, 3000, 4000, 5000, 6000, 7000, 8000]
  const lin = [0, 500, 1000, 1500, 2000, 2500, 3000, 3500, 4000, 4500, 5000, 5500, 6000, 6500, 7000, 7500, 8000]
  const base = scale === 'linear' ? (hi - lo > 5000 ? lin.filter((f) => f % 1000 === 0) : lin) : all
  return base.filter((f) => f >= lo && f <= hi)
}

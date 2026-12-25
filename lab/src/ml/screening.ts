import type { Analysis, ClassId, Label, LabelClass, LevelRow, ModelBundle } from '../types'
import { classFor, roleMap, roleOf, type Role } from './roles'
import { suggestLabels, type SuggestOptions } from './suggest'
import { WINDOW_MS } from './train'

/** Audio-only screening hints. Not a diagnosis. There is deliberately no AHI and no severity grade. */
export interface ScreenOptions {
  minPauseS?: number // default 10
  maxPauseS?: number // longer quiet stretches are not listed as pauses (out of bed, nothing breathing-like captured)
  roles?: Map<ClassId, Role>
}
export type Confidence = 'high' | 'medium' | 'low'
export interface Candidate {
  startMs: number; endMs: number; durationS: number
  confidence: Confidence; reasons: string[]
  endedBy: 'gasp' | 'snort' | 'loud snore' | 'breathing' | 'snoring'
}
export interface Percentiles { p10: number; p50: number; p90: number; p99: number; max: number }
export interface HourRow { index: number; startMs: number; audioMin: number; snoringMin: number; candidates: number; medianDb: number | null }
export interface Envelope { t0: number; fs: number; env: Float32Array }
export interface ScreenResult {
  audioMs: number
  snoringMs: number
  snoringShare: number | null
  breathingMs: number
  loudness: Percentiles | null
  snoringLoudness: Percentiles | null
  breathing: { ratePerMin: number | null; low: number | null; high: number | null; segments: number; tried: number; fs: number }
  candidates: Candidate[]
  candidatesPerHour: number | null
  quietStretches: { count: number; ms: number }
  hourly: HourRow[]
  notes: string[]
}

type Iv = [number, number]
const sortIv = (iv: Iv[]) => iv.slice().sort((a, b) => a[0] - b[0])
export function union(iv: Iv[], joinMs = 0): Iv[] {
  const out: Iv[] = []
  for (const x of sortIv(iv)) { const l = out[out.length - 1]; if (l && x[0] <= l[1] + joinMs) l[1] = Math.max(l[1], x[1]); else out.push([x[0], x[1]]) }
  return out
}
const total = (iv: Iv[]) => iv.reduce((s, x) => s + x[1] - x[0], 0)
const clip = (iv: Iv[], a: number, b: number) => iv.reduce((s, x) => s + Math.max(0, Math.min(x[1], b) - Math.max(x[0], a)), 0)

export function percentile(sorted: ArrayLike<number>, q: number): number {
  const n = sorted.length
  if (!n) return NaN
  const x = (n - 1) * q, i = Math.floor(x)
  return i + 1 < n ? sorted[i] + (sorted[i + 1] - sorted[i]) * (x - i) : sorted[i]
}
function pcts(v: number[]): Percentiles | null {
  if (!v.length) return null
  const s = Float64Array.from(v).sort()
  return { p10: percentile(s, 0.1), p50: percentile(s, 0.5), p90: percentile(s, 0.9), p99: percentile(s, 0.99), max: s[s.length - 1] }
}

/** Contiguous stretches that have audio. Windows overlap, so only real gaps split them. */
export function audioRuns(a: Pick<Analysis, 'startMs'>): Iv[] {
  return union(Array.from(a.startMs, s => [s, s + WINDOW_MS] as Iv), 100)
}

/** Level rows are stamped with the END of their second. Returns the rms values of rows overlapping [a, b]. */
function levelsIn(levels: LevelRow[], a: number, b: number): number[] {
  let lo = 0, hi = levels.length
  while (lo < hi) { const m = (lo + hi) >> 1; if (levels[m].t < a) lo = m + 1; else hi = m }
  const out: number[] = []
  for (let i = lo; i < levels.length && levels[i].t - 1000 < b; i++) out.push(levels[i].rms)
  return out
}
const median = (v: number[]) => v.length ? percentile(Float64Array.from(v).sort(), 0.5) : NaN

// ---- breathing rate ----
/** Autocorrelation estimate of breaths per minute for one stretch of envelope (dB). strength is the correlation at the chosen lag. */
export function breathingRate(env: ArrayLike<number>, fs: number, minRate = 6, maxRate = 30): { rate: number; strength: number } | null {
  const n = env.length
  let mu = 0
  for (let i = 0; i < n; i++) mu += env[i]
  mu /= n
  const x = Float64Array.from(env, v => v - mu)
  let v0 = 0
  for (const v of x) v0 += v * v
  if (v0 < 1e-9 || n < fs * 20) return null
  const lagMin = Math.max(2, Math.floor((60 / maxRate) * fs)), lagMax = Math.min(n >> 1, Math.ceil((60 / minRate) * fs))
  const ac: number[] = []
  for (let l = lagMin - 1; l <= lagMax + 1; l++) {
    let s = 0
    for (let i = 0; i + l < n; i++) s += x[i] * x[i + l]
    ac.push(s / v0)
  }
  const peaks: number[] = []
  for (let k = 1; k < ac.length - 1; k++) if (ac[k] > ac[k - 1] && ac[k] >= ac[k + 1]) peaks.push(k)
  if (!peaks.length) return null
  const top = Math.max(...peaks.map(k => ac[k]))
  const bi = peaks.find(k => ac[k] >= 0.85 * top)! // the first strong peak, so harmonics of the period do not win
  const best = ac[bi]
  const d = ac[bi - 1] - 2 * ac[bi] + ac[bi + 1]
  const lag = lagMin - 1 + bi + (d !== 0 ? 0.5 * (ac[bi - 1] - ac[bi + 1]) / d : 0)
  return { rate: (60 * fs) / lag, strength: best }
}

/** Median over 60 s windows (30 s hop) inside each envelope, keeping only clearly periodic ones. */
export function breathingOverNight(envs: Envelope[], minStrength = 0.3, maxRate = 30): ScreenResult['breathing'] {
  const rates: number[] = []
  let tried = 0
  for (const e of envs) {
    const w = Math.round(60 * e.fs), h = Math.round(30 * e.fs)
    for (let s = 0; s + w <= e.env.length; s += h) {
      tried++
      const r = breathingRate(e.env.subarray(s, s + w), e.fs, 6, maxRate)
      if (r && r.strength >= minStrength) rates.push(r.rate)
    }
  }
  const fs = envs.length ? Math.max(...envs.map(e => e.fs)) : 0
  if (rates.length < 3) return { ratePerMin: null, low: null, high: null, segments: rates.length, tried, fs }
  const s = Float64Array.from(rates).sort()
  return { ratePerMin: percentile(s, 0.5), low: percentile(s, 0.25), high: percentile(s, 0.75), segments: rates.length, tried, fs }
}

/** Envelope from the 1 Hz level rows, one per contiguous run of rows. Used when audio is not available. */
export function levelEnvelopes(levels: LevelRow[], runs: Iv[]): Envelope[] {
  const out: Envelope[] = []
  for (const [a, b] of runs) {
    const rows = levels.filter(r => r.t - 1000 >= a && r.t <= b)
    if (rows.length >= 60) out.push({ t0: rows[0].t - 1000, fs: 1, env: Float32Array.from(rows, r => r.rms) })
  }
  return out
}

// ---- main ----
export function screenNight(a: Analysis, levels: LevelRow[], labels: Label[], opts: ScreenOptions = {}, envelopes?: Envelope[]): ScreenResult {
  const roles = opts.roles ?? new Map<ClassId, Role>()
  const roleFor = (c: ClassId) => roles.get(c) ?? roleOf(c)
  const minPause = (opts.minPauseS ?? 10) * 1000, maxPause = (opts.maxPauseS ?? 120) * 1000
  const lv = levels.slice().sort((x, y) => x.t - y.t)
  const runs = audioRuns(a)
  const audioMs = total(runs)
  const byRole = (r: Role) => union(labels.filter(l => !l.deleted && !l.negative && l.nightId === a.nightId && roleFor(l.cls) === r).map(l => [l.startMs, l.endMs] as Iv))
  const snoring = byRole('snoring'), breathing = byRole('breathing'), gasp = byRole('gasp'), snort = byRole('snort')
  const speechCough = union([...byRole('speech'), ...byRole('cough')])
  const breathLike = union([...snoring, ...breathing, ...gasp, ...snort])
  const notes: string[] = []

  const snoringMs = clip(snoring, -Infinity, Infinity)
  const loud = pcts(lv.map(r => r.rms))
  const snoreRms = lv.filter(r => snoring.some(s => r.t > s[0] && r.t - 1000 < s[1])).map(r => r.rms)
  const floor = lv.length ? percentile(Float64Array.from(lv.map(r => r.rms)).sort(), 0.1) : NaN
  const snoreTypical = snoreRms.length ? percentile(Float64Array.from(snoreRms).sort(), 0.75) : NaN

  const candidates: Candidate[] = []
  let quietCount = 0, quietMs = 0
  for (let k = 0; k + 1 < breathLike.length; k++) {
    const gs = breathLike[k][1], ge = breathLike[k + 1][0], dur = ge - gs
    if (dur < minPause) continue
    const run = runs.find(r => r[0] <= gs && r[1] >= ge)
    if (!run) continue // part of the gap has no audio: dropped silence or a recording gap, not a pause
    if (dur > maxPause) { quietCount++; quietMs += dur; continue }
    const reasons: string[] = []
    let pts = 0
    const nextSnores = snoring.some(s => s[0] <= ge + 500 && s[1] > ge)
    let endedBy: Candidate['endedBy'] = nextSnores ? 'snoring' : 'breathing'
    const hit = (iv: Iv[]) => iv.some(x => x[1] > ge - 1000 && x[0] < ge + 4000)
    if (hit(gasp)) { endedBy = 'gasp'; pts += 2; reasons.push('Ended by a gasp') }
    else if (hit(snort)) { endedBy = 'snort'; pts += 2; reasons.push('Ended by a snort') }
    else if (nextSnores && Number.isFinite(snoreTypical) && Math.max(...levelsIn(lv, ge, ge + 3000), -Infinity) >= snoreTypical + 6) { endedBy = 'loud snore'; pts += 2; reasons.push('Ended by a louder snore') }
    if (snoring.some(s => s[1] === gs)) { pts += 1; reasons.push('Followed snoring') }
    const before = median(levelsIn(lv, gs - 5000, gs)), inside = median(levelsIn(lv, gs + 1000, ge - 1000))
    if (Number.isFinite(before) && Number.isFinite(inside) && before - inside >= 6) { pts += 1; reasons.push(`Level dropped ${Math.round(before - inside)} dB`) }
    if (dur >= 20000) { pts += 1; reasons.push('Longer than 20 s') }
    if (clip(speechCough, gs, ge) > 0) { pts -= 2; reasons.push('Speech or cough inside the pause') }
    if (Number.isFinite(inside) && Number.isFinite(floor) && inside > floor + 10) { pts -= 1; reasons.push('Other sound inside the pause') }
    candidates.push({ startMs: gs, endMs: ge, durationS: dur / 1000, endedBy, reasons, confidence: pts >= 3 ? 'high' : pts >= 2 ? 'medium' : 'low' })
  }

  const hours = audioMs / 3.6e6
  const levelSpan = lv.length ? lv[lv.length - 1].t - lv[0].t : 0
  if (audioMs < 3600e3) notes.push('Less than an hour of audio, so rates per hour are unreliable.')
  if (levelSpan > 0 && audioMs < levelSpan * 0.6) notes.push('Much of the night was not recorded as audio (dropped silence or gaps). Pauses inside those stretches cannot be seen.')
  if (!breathLike.length) notes.push('No snoring or breathing sounds were found, so no pauses can be listed. Check the gain settings.')

  const t0 = runs.length ? runs[0][0] : 0
  const nHours = runs.length ? Math.max(1, Math.ceil((runs[runs.length - 1][1] - t0) / 3.6e6 - 0.02)) : 0
  const hourly: HourRow[] = Array.from({ length: nHours }, (_, i) => {
    const s = t0 + i * 3.6e6, e = i === nHours - 1 ? Infinity : s + 3.6e6
    const rms = lv.filter(r => r.t > s && r.t <= e).map(r => r.rms)
    return {
      index: i, startMs: s, audioMin: clip(runs, s, e) / 60000, snoringMin: clip(snoring, s, e) / 60000,
      candidates: candidates.filter(c => c.startMs >= s && c.startMs < e).length, medianDb: rms.length ? median(rms) : null,
    }
  })

  const envs = envelopes?.length ? envelopes : levelEnvelopes(lv, runs)
  return {
    audioMs, snoringMs, snoringShare: audioMs > 0 ? snoringMs / audioMs : null, breathingMs: total(breathing),
    loudness: loud, snoringLoudness: pcts(snoreRms), breathing: breathingOverNight(envs, 0.3, envs.some(e => e.fs < 4) ? 24 : 30),
    candidates, candidatesPerHour: hours >= 0.5 ? candidates.length / hours : null,
    quietStretches: { count: quietCount, ms: quietMs }, hourly, notes,
  }
}

/** Event labels for screening: model suggestions (YAMNet scores for roles the model lacks) plus the user's own labels. */
export function eventLabels(a: Analysis, labels: Label[], model: ModelBundle | null, classes?: LabelClass[], sopts: SuggestOptions = {}): { labels: Label[]; roles: Map<ClassId, Role> } {
  const mine = labels.filter(l => l.nightId === a.nightId)
  let sug = suggestLabels(a, model, { ...sopts, labels: mine, classes })
  if (model) {
    const have = new Set(roleMap(classes, model.classes).values())
    const zero = suggestLabels(a, null, { ...sopts, labels: mine, classes }).filter(l => !have.has(roleOf(l.cls)!))
    sug = [...sug, ...zero]
  }
  const user = mine.filter(l => l.source === 'user' && !l.deleted && !l.negative)
  const all = [...sug, ...user]
  return { labels: all, roles: roleMap(classes, all.map(l => l.cls)) }
}

/** Rule labels for the candidates, with ids that are stable per start time. Confidence goes into score. */
export function candidateLabels(nightId: string, cands: Candidate[], classes?: LabelClass[]): Label[] {
  const now = Date.now(), cls = classFor('apnea', classes)
  return cands.map(c => ({
    id: `r:${nightId}:${Math.round(c.startMs)}`, nightId, startMs: c.startMs, endMs: c.endMs, cls, source: 'rule' as const,
    score: c.confidence === 'high' ? 0.9 : c.confidence === 'medium' ? 0.6 : 0.3, updatedAt: now,
  }))
}

/** Which old rule labels to remove and which new ones to write. Anything the user has already judged stays. */
export function replaceCandidates(existing: Label[], fresh: Label[]): { put: Label[]; remove: string[] } {
  const judged = existing.filter(l => l.source === 'user' && !l.deleted && roleOf(l.cls) === 'apnea')
  const put = fresh.filter(f => !judged.some(j => j.startMs < f.endMs && j.endMs > f.startMs))
  const keep = new Set(put.map(l => l.id))
  return { put, remove: existing.filter(l => l.source === 'rule' && !l.deleted && roleOf(l.cls) === 'apnea' && !keep.has(l.id)).map(l => l.id) }
}
export const confirmLabel = (l: Label): Label => ({ ...l, source: 'user', negative: undefined })
export const rejectLabel = (l: Label): Label => ({ ...l, source: 'user', negative: true })

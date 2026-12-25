import { HOP_SAMPLES } from '../types'
import type { Analysis, ClassId, Label, LabelClass, ModelBundle } from '../types'
import { YAMNET_KEEP } from './keep'
import { applyModel } from './head'
import { classFor, roleOf, type Role } from './roles'
import { WINDOW_MS } from './train'

export interface SuggestOptions {
  /** Existing labels: model labels never overlap a user label of the same class. */
  labels?: Label[]
  classes?: LabelClass[]
  minDurationMs?: number
  /** Events closer than this are merged. */
  mergeGapMs?: number
  /** A running event continues while the score stays above threshold * hysteresis. */
  hysteresis?: number
  /** YAMNet thresholds by role, used when there is no trained model. */
  zeroShot?: Partial<Record<Role, number>>
}
/** Defaults picked from one real bedroom night: the quiet-breathing score rarely passes 0.3, so breathing is lower. */
export const ZERO_SHOT: Record<string, number> = { snoring: 0.2, breathing: 0.15, gasp: 0.2, snort: 0.2, cough: 0.3, speech: 0.3 }

export const suggestId = (nightId: string, cls: ClassId, startMs: number) => `m:${nightId}:${cls}:${Math.round(startMs)}`

export function medianHop(startMs: ArrayLike<number>): number {
  const d: number[] = []
  for (let i = 1; i < Math.min(startMs.length, 2000); i++) if (startMs[i] > startMs[i - 1]) d.push(startMs[i] - startMs[i - 1])
  d.sort((a, b) => a - b)
  return d.length ? d[d.length >> 1] : (HOP_SAMPLES / 16)
}

export interface Series { cls: ClassId; p: Float32Array | number[]; thr: number }

/** Hysteresis run detection on one score series. Runs never cross a recording gap. */
export function findEvents(startMs: ArrayLike<number>, p: ArrayLike<number>, thr: number, o: { minDurationMs: number; mergeGapMs: number; hysteresis: number }): { startMs: number; endMs: number; peak: number }[] {
  const hop = medianHop(startMs), low = thr * o.hysteresis
  const ev: { startMs: number; endMs: number; peak: number }[] = []
  let cur: { s: number; e: number; peak: number } | null = null
  const close = () => { if (cur) ev.push({ startMs: cur.s, endMs: cur.e + WINDOW_MS, peak: cur.peak }); cur = null }
  for (let i = 0; i < startMs.length; i++) {
    if (cur && startMs[i] - startMs[i - 1] > hop * 1.5) close()
    if (cur ? p[i] >= low : p[i] >= thr) {
      if (cur) { cur.e = startMs[i]; cur.peak = Math.max(cur.peak, p[i]) } else cur = { s: startMs[i], e: startMs[i], peak: p[i] }
    } else close()
  }
  close()
  const merged: typeof ev = []
  for (const e of ev) {
    const l = merged[merged.length - 1]
    if (l && e.startMs - l.endMs <= o.mergeGapMs) { l.endMs = e.endMs; l.peak = Math.max(l.peak, e.peak) } else merged.push({ ...e })
  }
  return merged.filter(e => e.endMs - e.startMs >= o.minDurationMs)
}

/** Merge windows above threshold into labels (source 'model'). With no model, uses YAMNet's own scores. */
export function suggestLabels(a: Analysis, m: ModelBundle | null, opts: SuggestOptions = {}): Label[] {
  const o = { minDurationMs: opts.minDurationMs ?? 1400, mergeGapMs: opts.mergeGapMs ?? 1000, hysteresis: opts.hysteresis ?? 0.6 }
  const n = a.startMs.length
  const series: Series[] = []
  if (m) {
    const P = applyModel(m, a), C = m.classes.length
    m.classes.forEach((cls, c) => series.push({ cls, p: Float32Array.from({ length: n }, (_, i) => P[i * C + c]), thr: m.thresholds[c] }))
  } else {
    const K = YAMNET_KEEP.length
    YAMNET_KEEP.forEach((k, j) => {
      const role = roleOf(k.name) as Role | null
      if (!role) return
      const cls = classFor(role, opts.classes), thr = opts.zeroShot?.[role] ?? ZERO_SHOT[role]
      const same = series.find(s => s.cls === cls)
      // Two sounds can share a class (gasp and snort): keep the stronger one, on the first one's scale.
      if (same) for (let i = 0; i < n; i++) same.p[i] = Math.max(same.p[i], Math.min(1, a.scores[i * K + j] * same.thr / thr))
      else series.push({ cls, p: Float32Array.from({ length: n }, (_, i) => a.scores[i * K + j]), thr })
    })
  }
  const now = Date.now(), out: Label[] = []
  for (const s of series) {
    const mine = (opts.labels ?? []).filter(l => l.source === 'user' && !l.deleted && l.cls === s.cls && l.nightId === a.nightId)
    for (const e of findEvents(a.startMs, s.p, s.thr, o)) {
      if (mine.some(l => l.startMs < e.endMs && l.endMs > e.startMs)) continue
      out.push({ id: suggestId(a.nightId, s.cls, e.startMs), nightId: a.nightId, startMs: e.startMs, endMs: e.endMs, cls: s.cls, source: 'model', score: e.peak, modelId: m?.id, updatedAt: now })
    }
  }
  return out.sort((x, y) => x.startMs - y.startMs)
}

/** Labels to write so that a new run replaces the old model suggestions of a night (user and rule labels stay). */
export function replaceSuggestions(existing: Label[], fresh: Label[]): { put: Label[]; remove: string[] } {
  const keep = new Set(fresh.map(l => l.id))
  return { put: fresh, remove: existing.filter(l => l.source === 'model' && !l.deleted && !keep.has(l.id)).map(l => l.id) }
}

export interface Uncertain { index: number; startMs: number; u: number }
/**
 * Windows ranked for tagging, most uncertain first. Per class the score's distance to the model's threshold
 * is scaled to 0..1; a window's uncertainty is that of its least certain class. With no model, YAMNet's scores are used.
 * Windows already covered by a user label are skipped when labels are given.
 */
export function uncertainty(a: Analysis, m: ModelBundle | null, o: { labels?: Label[]; limit?: number } = {}): Uncertain[] {
  const n = a.startMs.length
  let P: Float32Array, C: number, thr: number[]
  if (m) { P = applyModel(m, a); C = m.classes.length; thr = m.thresholds }
  else {
    const idx = YAMNET_KEEP.map((k, j) => (roleOf(k.name) ? j : -1)).filter(j => j >= 0)
    C = idx.length; thr = idx.map(j => ZERO_SHOT[roleOf(YAMNET_KEEP[j].name)!])
    P = new Float32Array(n * C)
    for (let i = 0; i < n; i++) idx.forEach((j, c) => { P[i * C + c] = a.scores[i * YAMNET_KEEP.length + j] })
  }
  const user = (o.labels ?? []).filter(l => l.source === 'user' && !l.deleted && l.nightId === a.nightId).sort((x, y) => x.startMs - y.startMs)
  const out: Uncertain[] = []
  for (let i = 0; i < n; i++) {
    const s = a.startMs[i]
    if (user.some(l => l.startMs < s + WINDOW_MS && l.endMs > s)) continue
    let u = 0
    for (let c = 0; c < C; c++) {
      const p = P[i * C + c], t = thr[c]
      u = Math.max(u, 1 - Math.abs(p - t) / (p >= t ? 1 - t : t))
    }
    out.push({ index: i, startMs: s, u })
  }
  out.sort((x, y) => y.u - x.u || x.index - y.index)
  return out.slice(0, o.limit ?? 200)
}

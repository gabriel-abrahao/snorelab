import type { Analysis, Label, LabelClass, ModelBundle } from '../../types'
import { WINDOW_SAMPLES, SAMPLE_RATE } from '../../types'
import { classFor, roleOf } from '../../ml/roles'
import { uncertainty } from '../../ml/suggest'
import { classOf, type Scores } from './model'

export const WIN_MS = (WINDOW_SAMPLES / SAMPLE_RATE) * 1000

/** Per-window curves: the active model's classes, or YAMNet's own scores when there is no model. */
export async function buildScores(a: Analysis, model: ModelBundle | null, classes: LabelClass[]): Promise<Scores> {
  const ml = await import('../../ml/engine')
  const n = a.startMs.length
  if (model) {
    const P = ml.applyModel(model, a), C = model.classes.length
    return { startMs: a.startMs, winMs: WIN_MS, source: model.name, series: model.classes.map((cls, c) => ({ name: classOf(classes, cls).name, color: classOf(classes, cls).color, thr: model.thresholds[c], p: Float32Array.from({ length: n }, (_, i) => P[i * C + c]) })) }
  }
  const K = ml.YAMNET_KEEP.length
  const series = ml.YAMNET_KEEP.flatMap((k, j) => {
    if (k.name === 'Silence') return []
    const role = roleOf(k.name), c = role ? classOf(classes, classFor(role, classes)) : { name: k.name, color: '#9aa5b1' }
    return [{ name: k.name, color: c.color, p: Float32Array.from({ length: n }, (_, i) => a.scores[i * K + j]) }]
  })
  return { startMs: a.startMs, winMs: WIN_MS, source: 'YAMNet', series }
}

/** Next (or previous) uncertain window, ranked by package B's uncertainty measure, in time order. */
export function nextUncertain(a: Analysis, m: ModelBundle | null, labels: Label[], from: number, dir: 1 | -1, minU = 0.5): { a: number; b: number } | undefined {
  const list = uncertaintyFn(a, m, labels).filter((u) => u.u >= minU).sort((x, y) => x.startMs - y.startMs)
  if (dir > 0) { const u = list.find((x) => x.startMs > from + 1); return u && { a: u.startMs, b: u.startMs + WIN_MS } }
  for (let i = list.length - 1; i >= 0; i--) if (list[i].startMs < from - 1) return { a: list[i].startMs, b: list[i].startMs + WIN_MS }
}
const uncertaintyFn = (a: Analysis, m: ModelBundle | null, labels: Label[]) => uncertainty(a, m, { labels, limit: 2000 })

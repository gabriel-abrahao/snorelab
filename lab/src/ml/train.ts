import { WINDOW_SAMPLES } from '../types'
import type { Analysis, Label, Metrics, ModelBundle, OnProgress } from '../types'
import { bundleId, DIM, sigmoid } from './head'

export interface TrainOptions {
  name: string; classes: string[]; epochs: number; learningRate: number; l2: number; valNights: string[] | 'auto'
  seed?: number; guardS?: number
}
export type TrainJob = { analyses: Analysis[]; labels: Label[]; options: TrainOptions }
export type TrainOut = { type: 'progress'; progress: Parameters<OnProgress>[0] } | { type: 'done'; model: ModelBundle } | { type: 'error'; message: string }

export const WINDOW_MS = (WINDOW_SAMPLES / 16000) * 1000
export const MIN_POSITIVES = 10
export const MIN_NEGATIVES = 10

/** One row per window that has at least one defined class. Y and M are [rows, classes]. */
export interface Dataset { X: Float32Array; Y: Uint8Array; M: Uint8Array; night: Uint16Array; t: Float64Array; nights: string[]; classes: string[]; rows: number }

type Iv = [number, number]
function merge(iv: Iv[]): Iv[] {
  const s = iv.slice().sort((a, b) => a[0] - b[0]), out: Iv[] = []
  for (const x of s) { const l = out[out.length - 1]; if (l && x[0] <= l[1]) l[1] = Math.max(l[1], x[1]); else out.push([x[0], x[1]]) }
  return out
}
/** Fraction of each window [start, start + winMs) covered by the (merged) intervals. */
export function coverage(starts: ArrayLike<number>, iv: Iv[], winMs = WINDOW_MS): Float32Array {
  const out = new Float32Array(starts.length)
  if (!iv.length) return out
  for (let i = 0; i < starts.length; i++) {
    const a = starts[i], b = a + winMs
    let lo = 0, hi = iv.length
    while (lo < hi) { const mid = (lo + hi) >> 1; if (iv[mid][1] <= a) lo = mid + 1; else hi = mid }
    let c = 0
    for (let k = lo; k < iv.length && iv[k][0] < b; k++) c += Math.min(b, iv[k][1]) - Math.max(a, iv[k][0])
    out[i] = c / winMs
  }
  return out
}

export function buildDataset(analyses: Analysis[], labels: Label[], classes: string[]): Dataset {
  const C = classes.length
  const user = labels.filter(l => l.source === 'user' && !l.deleted && l.endMs > l.startMs)
  const rowsX: Float32Array[] = [], rowsY: number[][] = [], rowsM: number[][] = [], rowsN: number[] = [], rowsT: number[] = []
  const nights = analyses.map(a => a.nightId)
  analyses.forEach((a, ni) => {
    const mine = user.filter(l => l.nightId === a.nightId)
    const iv = (f: (l: Label) => boolean) => merge(mine.filter(f).map(l => [l.startMs, l.endMs] as Iv))
    const pos = classes.map(c => coverage(a.startMs, iv(l => l.cls === c && !l.negative)))
    const neg = classes.map(c => coverage(a.startMs, iv(l => l.cls === c && !!l.negative)))
    const other = classes.map(c => coverage(a.startMs, iv(l => l.cls !== c && !l.negative)))
    for (let i = 0; i < a.startMs.length; i++) {
      const y: number[] = [], m: number[] = []
      let any = false
      for (let c = 0; c < C; c++) {
        const p = pos[c][i] >= 0.5, n = neg[c][i] >= 0.5, o = other[c][i] >= 0.5
        if (p && !n) { y.push(1); m.push(1); any = true } else if (!p && (n || o)) { y.push(0); m.push(1); any = true } else { y.push(0); m.push(0) }
      }
      if (any) { rowsX.push(a.embeddings.subarray(i * DIM, (i + 1) * DIM)); rowsY.push(y); rowsM.push(m); rowsN.push(ni); rowsT.push(a.startMs[i]) }
    }
  })
  const n = rowsX.length
  const X = new Float32Array(n * DIM), Y = new Uint8Array(n * C), M = new Uint8Array(n * C)
  rowsX.forEach((r, i) => { X.set(r, i * DIM); Y.set(rowsY[i], i * C); M.set(rowsM[i], i * C) })
  return { X, Y, M, night: Uint16Array.from(rowsN), t: Float64Array.from(rowsT), nights, classes, rows: n }
}

export function classCounts(ds: Dataset, idx?: ArrayLike<number>): { pos: number; neg: number }[] {
  const C = ds.classes.length, out = ds.classes.map(() => ({ pos: 0, neg: 0 }))
  const n = idx ? idx.length : ds.rows
  for (let k = 0; k < n; k++) { const i = idx ? idx[k] : k; for (let c = 0; c < C; c++) if (ds.M[i * C + c]) ds.Y[i * C + c] ? out[c].pos++ : out[c].neg++ }
  return out
}

function checkCounts(ds: Dataset, counts: { pos: number; neg: number }[], where: string, min: [number, number]) {
  const bad = counts.map((c, i) => ({ ...c, name: ds.classes[i] })).filter(c => c.pos < min[0] || c.neg < min[1])
  if (bad.length) throw new Error(bad.map(c => `"${c.name}" has ${c.pos} positive and ${c.neg} negative windows${where} (needs at least ${min[0]} and ${min[1]})`).join('; ') + '. Label more, or leave that class out.')
}

export interface Split { train: Int32Array; val: Int32Array; kind: ModelBundle['split']; trainNights: string[]; valNights: string[] }

/** By night with 2 or more labelled nights. A single night is cut into 10 time blocks, 2 of them validation, with a guard gap. */
export function makeSplit(ds: Dataset, valNights: string[] | 'auto', guardS = 30): Split {
  const used = [...new Set(Array.from(ds.night, n => n))].map(n => ds.nights[n]).sort()
  const all = Int32Array.from({ length: ds.rows }, (_, i) => i)
  if (used.length >= 2) {
    let val: string[]
    if (valNights === 'auto') val = used.slice(used.length - Math.max(1, Math.round(used.length / 4)))
    else {
      val = valNights.filter(v => used.includes(v))
      if (!val.length || val.length === used.length) throw new Error('Pick validation nights that are labelled, and keep at least one labelled night for training.')
    }
    const isVal = (i: number) => val.includes(ds.nights[ds.night[i]])
    return { train: all.filter(i => !isVal(i)), val: all.filter(isVal), kind: 'by-night', trainNights: used.filter(u => !val.includes(u)), valNights: val }
  }
  if (ds.rows < 100) return { train: all, val: new Int32Array(0), kind: 'none', trainNights: used, valNights: [] }
  const order = all.slice().sort((a, b) => ds.t[a] - ds.t[b])
  const B = 10, blockOf = (k: number) => Math.floor((k * B) / order.length)
  const ranges: Iv[] = []
  for (const b of [3, 8]) {
    const ks = order.filter((_, k) => blockOf(k) === b)
    ranges.push([ds.t[ks[0]], ds.t[ks[ks.length - 1]]])
  }
  const g = guardS * 1000
  const train: number[] = [], val: number[] = []
  for (const i of order) {
    const t = ds.t[i]
    if (ranges.some(r => t >= r[0] && t <= r[1])) val.push(i)
    else if (!ranges.some(r => t > r[0] - g && t < r[1] + g)) train.push(i)
  }
  return { train: Int32Array.from(train), val: Int32Array.from(val), kind: 'by-time', trainNights: used, valNights: [] }
}

function rng(seed: number) {
  let a = seed >>> 0
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
}

export interface Head { mean: Float32Array; std: Float32Array; weights: Float32Array; bias: Float32Array }

export function standardiser(ds: Dataset, idx: ArrayLike<number>): { mean: Float32Array; std: Float32Array } {
  const mean = new Float64Array(DIM), sq = new Float64Array(DIM), n = idx.length
  for (let k = 0; k < n; k++) { const o = idx[k] * DIM; for (let d = 0; d < DIM; d++) { const v = ds.X[o + d]; mean[d] += v; sq[d] += v * v } }
  const m = new Float32Array(DIM), s = new Float32Array(DIM)
  for (let d = 0; d < DIM; d++) { const mu = mean[d] / n; m[d] = mu; s[d] = Math.max(Math.sqrt(Math.max(sq[d] / n - mu * mu, 0)), 1e-3) }
  return { mean: m, std: s }
}

/** Logistic heads, one sigmoid per class, masked and class-weighted, Adam + L2, minibatch with a seeded shuffle. */
export function fitHeads(ds: Dataset, idx: Int32Array, o: TrainOptions, on?: OnProgress): Head {
  const C = ds.classes.length, n = idx.length
  const { mean, std } = standardiser(ds, idx)
  const Z = new Float32Array(n * DIM)
  for (let k = 0; k < n; k++) { const s = idx[k] * DIM; for (let d = 0; d < DIM; d++) Z[k * DIM + d] = (ds.X[s + d] - mean[d]) / std[d] }
  const counts = classCounts(ds, idx)
  const wPos = counts.map(c => (c.pos + c.neg) / (2 * Math.max(c.pos, 1))), wNeg = counts.map(c => (c.pos + c.neg) / (2 * Math.max(c.neg, 1)))
  const W = new Float32Array(C * DIM), b = new Float32Array(C)
  const mW = new Float32Array(C * DIM), vW = new Float32Array(C * DIM), mB = new Float32Array(C), vB = new Float32Array(C)
  const gW = new Float32Array(C * DIM), gB = new Float32Array(C)
  const rand = rng(o.seed ?? 1), order = Int32Array.from({ length: n }, (_, i) => i)
  const BATCH = 64, b1 = 0.9, b2 = 0.999
  let step = 0
  for (let ep = 0; ep < o.epochs; ep++) {
    for (let i = n - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); const t = order[i]; order[i] = order[j]; order[j] = t }
    let loss = 0, cnt = 0
    for (let s0 = 0; s0 < n; s0 += BATCH) {
      const e = Math.min(n, s0 + BATCH)
      gW.fill(0); gB.fill(0)
      for (let q = s0; q < e; q++) {
        const k = order[q], r = idx[k], zo = k * DIM
        for (let c = 0; c < C; c++) {
          if (!ds.M[r * C + c]) continue
          let z = b[c]; const wo = c * DIM
          for (let d = 0; d < DIM; d++) z += W[wo + d] * Z[zo + d]
          const p = sigmoid(z), y = ds.Y[r * C + c], w = y ? wPos[c] : wNeg[c], g = w * (p - y)
          loss += -w * Math.log(Math.max(y ? p : 1 - p, 1e-12)); cnt++
          gB[c] += g
          for (let d = 0; d < DIM; d++) gW[wo + d] += g * Z[zo + d]
        }
      }
      step++
      const inv = 1 / (e - s0), c1 = 1 - Math.pow(b1, step), c2 = 1 - Math.pow(b2, step)
      const upd = (p: Float32Array, g: Float32Array, m: Float32Array, v: Float32Array, i: number, reg: number) => {
        const gi = g[i] * inv + reg
        m[i] = b1 * m[i] + (1 - b1) * gi; v[i] = b2 * v[i] + (1 - b2) * gi * gi
        p[i] -= o.learningRate * (m[i] / c1) / (Math.sqrt(v[i] / c2) + 1e-8)
      }
      for (let i = 0; i < C * DIM; i++) upd(W, gW, mW, vW, i, o.l2 * W[i])
      for (let c = 0; c < C; c++) upd(b, gB, mB, vB, c, 0)
    }
    on?.({ done: ep + 1, total: o.epochs, note: `Epoch ${ep + 1} of ${o.epochs}, loss ${(loss / Math.max(cnt, 1)).toFixed(3)}` })
  }
  return { mean, std, weights: W, bias: b }
}

export function predictRows(h: Head, ds: Dataset, idx: ArrayLike<number>, C: number): Float32Array {
  const out = new Float32Array(idx.length * C), z = new Float32Array(DIM)
  for (let k = 0; k < idx.length; k++) {
    const o = idx[k] * DIM
    for (let d = 0; d < DIM; d++) z[d] = (ds.X[o + d] - h.mean[d]) / h.std[d]
    for (let c = 0; c < C; c++) { let s = h.bias[c]; for (let d = 0; d < DIM; d++) s += h.weights[c * DIM + d] * z[d]; out[k * C + c] = sigmoid(s) }
  }
  return out
}

// ---- metrics ----
export interface Counts { tp: number; fp: number; fn: number; tn: number }
export function confusion(scores: ArrayLike<number>, y: ArrayLike<number>, thr: number): Counts {
  const c = { tp: 0, fp: 0, fn: 0, tn: 0 }
  for (let i = 0; i < scores.length; i++) { const p = scores[i] >= thr; y[i] ? (p ? c.tp++ : c.fn++) : (p ? c.fp++ : c.tn++) }
  return c
}
export const f1Of = (c: Counts) => (2 * c.tp + c.fp + c.fn) === 0 ? 0 : (2 * c.tp) / (2 * c.tp + c.fp + c.fn)

/** Step-wise average precision (the sklearn definition); ties in score form one step. null without positives. */
export function averagePrecision(scores: ArrayLike<number>, y: ArrayLike<number>): number | null {
  const P = Array.from(y).filter(Boolean).length
  if (!P) return null
  const ord = Array.from(scores, (_, i) => i).sort((a, b) => scores[b] - scores[a])
  let tp = 0, fp = 0, prevR = 0, ap = 0
  for (let k = 0; k < ord.length;) {
    let j = k
    while (j < ord.length && scores[ord[j]] === scores[ord[k]]) { y[ord[j]] ? tp++ : fp++; j++ }
    const R = tp / P
    ap += (R - prevR) * (tp / (tp + fp)); prevR = R; k = j
  }
  return ap
}

/** The threshold with the best F1. Between two neighbouring scores it takes the middle. Highest threshold wins ties. */
export function bestThreshold(scores: ArrayLike<number>, y: ArrayLike<number>): number {
  const u = [...new Set(Array.from(scores))].sort((a, b) => b - a)
  let best = 0.5, bestF = -1
  for (let i = 0; i < u.length; i++) {
    const thr = i + 1 < u.length ? (u[i] + u[i + 1]) / 2 : u[i] * 0.5
    const f = f1Of(confusion(scores, y, thr))
    if (f > bestF + 1e-12) { bestF = f; best = thr }
  }
  return Math.min(Math.max(best, 0.001), 0.999)
}

export function metricsFor(cls: string, scores: ArrayLike<number>, y: ArrayLike<number>, thr: number): Metrics {
  const c = confusion(scores, y, thr), positives = c.tp + c.fn, negatives = c.fp + c.tn
  if (!positives || !negatives) return { cls, positives, negatives, precision: null, recall: null, f1: null, averagePrecision: null }
  const precision = c.tp + c.fp ? c.tp / (c.tp + c.fp) : null
  const recall = c.tp / positives
  return { cls, positives, negatives, precision, recall, f1: precision === null ? null : f1Of(c), averagePrecision: averagePrecision(scores, y) }
}

/** Full pipeline: dataset, split, fit, thresholds and metrics on validation, content hash. */
export async function trainBundle(analyses: Analysis[], labels: Label[], o: TrainOptions, on?: OnProgress): Promise<ModelBundle> {
  if (!o.classes.length) throw new Error('Pick at least one class')
  const pre = analyses[0].preprocess
  if (analyses.some(a => a.preprocess.targetRmsDb !== pre.targetRmsDb || a.preprocess.maxGainDb !== pre.maxGainDb))
    throw new Error('The nights were analysed with different gain settings. Analyse them again with the same settings.')
  const ds = buildDataset(analyses, labels, o.classes)
  checkCounts(ds, classCounts(ds), '', [MIN_POSITIVES, MIN_NEGATIVES])
  const sp = makeSplit(ds, o.valNights, o.guardS ?? 30)
  checkCounts(ds, classCounts(ds, sp.train), sp.kind === 'by-night' ? ' in the training nights' : ' left for training', [5, 5])
  const head = fitHeads(ds, sp.train, o, on)
  const C = o.classes.length
  const evalIdx = sp.val.length ? sp.val : sp.train
  const P = predictRows(head, ds, evalIdx, C)
  const thresholds: number[] = [], metrics: Metrics[] = []
  o.classes.forEach((cls, c) => {
    const s: number[] = [], y: number[] = []
    evalIdx.forEach((r, k) => { if (ds.M[r * C + c]) { s.push(P[k * C + c]); y.push(ds.Y[r * C + c]) } })
    const hasBoth = y.includes(1) && y.includes(0)
    const thr = hasBoth ? bestThreshold(s, y) : 0.5
    thresholds.push(thr)
    metrics.push(metricsFor(cls, s, y, thr))
  })
  const now = Date.now()
  const m: ModelBundle = {
    id: '', name: o.name, createdAt: now, updatedAt: now, backbone: 'yamnet-1', preprocess: { ...pre }, classes: [...o.classes],
    ...head, thresholds, trainNights: sp.trainNights, valNights: sp.valNights, split: sp.val.length ? sp.kind : 'none', metrics,
  }
  m.id = await bundleId(m)
  return m
}

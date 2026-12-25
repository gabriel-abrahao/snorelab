import type { AudioSpan, GateParams, Label, LabelClass, ModelBundle, Night, Settings } from '../types'
import { MAX_FILE_BYTES, MAX_FILES_PER_NIGHT, b64urlDecode, b64urlEncode, isNum, safeName, str } from './util'

const rec = (x: unknown): Record<string, unknown> | null => (x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : null)
const idOk = (x: unknown, max = 100): x is string => typeof x === 'string' && /^[\w.:-]{1,}$/.test(x) && x.length <= max

export function validLabel(x: unknown, nightId?: string): Label | null {
  const o = rec(x)
  if (!o || !idOk(o.id) || !isNum(o.startMs) || !isNum(o.endMs) || !isNum(o.updatedAt) || !idOk(o.cls, 64)) return null
  const nid = nightId ?? o.nightId
  if (!safeName(nid)) return null
  if (o.source !== 'user' && o.source !== 'model' && o.source !== 'rule') return null
  const l: Label = { id: o.id, nightId: nid as string, startMs: o.startMs, endMs: o.endMs, cls: o.cls, source: o.source, updatedAt: o.updatedAt }
  if (o.negative === true) l.negative = true
  if (isNum(o.score)) l.score = o.score
  if (idOk(o.modelId, 128)) l.modelId = o.modelId
  if (o.deleted === true) l.deleted = true
  return l
}

export function validNight(x: unknown): Night | null {
  const o = rec(x)
  if (!o || !safeName(o.id) || !isNum(o.startMs) || !isNum(o.endMs) || !isNum(o.updatedAt)) return null
  if (!Array.isArray(o.files) || o.files.length > MAX_FILES_PER_NIGHT || !Array.isArray(o.spans) || o.spans.length > 50000) return null
  const files: Night['files'] = []
  for (const f of o.files) {
    const r = rec(f)
    if (!r || !safeName(r.name) || !isNum(r.size) || r.size < 0 || r.size > MAX_FILE_BYTES || !Number.isInteger(r.size)) return null
    files.push({ name: r.name as string, size: r.size })
  }
  const spans: AudioSpan[] = []
  for (const s of o.spans) {
    const r = rec(s)
    if (!r || !safeName(r.file) || !isNum(r.offsetSamples) || !isNum(r.samples) || !isNum(r.startMs) || r.offsetSamples < 0 || r.samples < 0) return null
    spans.push({ file: r.file as string, offsetSamples: r.offsetSamples, samples: r.samples, startMs: r.startMs })
  }
  const n: Night = {
    id: o.id as string, startMs: o.startMs, endMs: o.endMs, device: str(o.device, 80), origin: 'stored', files, spans,
    note: str(o.note, 4000), updatedAt: o.updatedAt,
  }
  if (o.deleted === true) n.deleted = true
  return n
}

function validGate(x: unknown): GateParams | null {
  const o = rec(x)
  if (!o || (o.mode !== 'relative' && o.mode !== 'absolute')) return null
  const k = ['thresholdDb', 'hysteresisDb', 'floorPercentile', 'floorWindowS', 'minActiveMs', 'preRollS', 'postRollS', 'minGapS'] as const
  if (!k.every((f) => isNum(o[f]) && Math.abs(o[f] as number) < 1e6)) return null
  return Object.fromEntries([['mode', o.mode], ...k.map((f) => [f, o[f]])]) as unknown as GateParams
}
const validClass = (x: unknown): LabelClass | null => {
  const o = rec(x)
  if (!o || !idOk(o.id, 40) || typeof o.name !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(String(o.color)) || typeof o.key !== 'string') return null
  return { id: o.id, name: o.name.slice(0, 60), color: o.color as string, key: o.key.slice(0, 1) }
}
export function validSettings(x: unknown): Settings | null {
  const o = rec(x), p = rec(o?.preprocess), g = validGate(o?.gate)
  if (!o || !p || !g || !isNum(o.updatedAt) || !Array.isArray(o.classes) || o.classes.length > 64) return null
  const classes = o.classes.map(validClass)
  if (classes.some((c) => !c)) return null
  if (!(p.targetRmsDb === null || (isNum(p.targetRmsDb) && Math.abs(p.targetRmsDb) < 200)) || !isNum(p.maxGainDb)) return null
  return {
    classes: classes as LabelClass[], preprocess: { targetRmsDb: p.targetRmsDb as number | null, maxGainDb: p.maxGainDb }, gate: g,
    activeModelId: idOk(o.activeModelId, 128) ? o.activeModelId : null, updatedAt: o.updatedAt,
  }
}

/** Models travel as JSON metadata plus one lossless base64url blob of the Float32Arrays. */
export function encodeModel(m: ModelBundle): { meta: Record<string, unknown>; data: string } {
  const { mean, std, weights, bias, ...meta } = m
  const all = new Float32Array(mean.length + std.length + weights.length + bias.length)
  all.set(mean, 0); all.set(std, mean.length); all.set(weights, mean.length + std.length); all.set(bias, mean.length + std.length + weights.length)
  return { meta: { ...meta, dim: mean.length }, data: b64urlEncode(new Uint8Array(all.buffer)) }
}
export function decodeModel(metaIn: unknown, data: string): ModelBundle | null {
  const o = rec(metaIn)
  try {
    if (!o || !idOk(o.id, 128) || o.backbone !== 'yamnet-1' || !isNum(o.updatedAt) || !isNum(o.createdAt) || !Array.isArray(o.classes) || !Number.isInteger(o.dim)) return null
    const dim = o.dim as number, n = o.classes.length
    if (o.deleted === true) {
      const e = new Float32Array(0)
      return { id: o.id as string, name: str(o.name, 120), createdAt: o.createdAt, updatedAt: o.updatedAt, backbone: 'yamnet-1', preprocess: { targetRmsDb: null, maxGainDb: 0 }, classes: [], mean: e, std: e, weights: e, bias: e, thresholds: [], trainNights: [], valNights: [], split: 'none', metrics: [], deleted: true }
    }
    if (dim < 0 || dim > 4096 || n > 64 || !o.classes.every((c) => idOk(c, 64))) return null
    const raw = b64urlDecode(data)
    if (raw.length !== 4 * (2 * dim + n * dim + n)) return null
    const f = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length))
    if (f.some((v) => !Number.isFinite(v))) return null
    const p = rec(o.preprocess)
    if (!p || !isNum(p.maxGainDb) || !(p.targetRmsDb === null || isNum(p.targetRmsDb))) return null
    const th = o.thresholds
    if (!Array.isArray(th) || th.length !== n || !th.every(isNum)) return null
    const ids = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string').slice(0, 5000) : [])
    const metrics = Array.isArray(o.metrics) ? o.metrics.slice(0, 64).filter((m) => rec(m) && idOk(rec(m)!.cls, 64)) : []
    const m: ModelBundle = {
      id: o.id as string, name: str(o.name, 120), createdAt: o.createdAt, updatedAt: o.updatedAt, backbone: 'yamnet-1',
      preprocess: { targetRmsDb: p.targetRmsDb as number | null, maxGainDb: p.maxGainDb }, classes: o.classes as string[],
      mean: f.slice(0, dim), std: f.slice(dim, 2 * dim), weights: f.slice(2 * dim, 2 * dim + n * dim), bias: f.slice(2 * dim + n * dim),
      thresholds: th as number[], trainNights: ids(o.trainNights), valNights: ids(o.valNights),
      split: o.split === 'by-night' || o.split === 'by-time' ? o.split : 'none', metrics: metrics as ModelBundle['metrics'],
    }
    if (o.deleted === true) m.deleted = true
    return m
  } catch { return null }
}

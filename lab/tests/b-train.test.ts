import { describe, expect, it } from 'vitest'
import { averagePrecision, bestThreshold, buildDataset, classCounts, coverage, fitHeads, makeSplit, metricsFor, trainBundle } from '../src/ml/train'
import { applyModel, exportBundle, importBundle, sha256Hex } from '../src/ml/head'
import { analysis, gauss, label, rng, starts } from './b-util'

const opts = { name: 't', classes: ['snore', 'cough'], epochs: 25, learningRate: 0.01, l2: 0.001, valNights: 'auto' as const, seed: 3 }

/** Window i is class A (centre +s in dims 0..) or B or background; noise sd 1. */
function synth(nightId: string, seed: number, sep: number, t0 = 0) {
  const r = rng(seed)
  const st = starts(t0, 600) // 1250 windows
  const kind = (i: number) => Math.floor(i / 50) % 3 // blocks of 50 windows: snore, cough, background
  const a = analysis(nightId, st, i => {
    const v = new Float32Array(1024)
    for (let d = 0; d < 1024; d++) v[d] = gauss(r) + (kind(i) === 0 && d < 20 ? sep : 0) + (kind(i) === 1 && d >= 20 && d < 40 ? sep : 0)
    return v
  })
  const labels = []
  for (let i = 0; i < st.length; i += 50) {
    const k = kind(i)
    if (k < 2) labels.push(label(nightId, k === 0 ? 'snore' : 'cough', st[i], st[Math.min(i + 49, st.length - 1)] + 975))
    else labels.push(label(nightId, 'snore', st[i], st[Math.min(i + 49, st.length - 1)] + 975, { negative: true }))
  }
  return { a, labels, st }
}

describe('label masking', () => {
  const st = [0, 480, 960, 1440, 1920, 2400, 2880]
  const a = analysis('n', st)
  it('coverage is the covered fraction of the window', () => {
    const c = coverage(st, [[0, 487.5]])
    expect(c[0]).toBeCloseTo(0.5, 3); expect(c[1]).toBeCloseTo(7.5 / 975, 3); expect(c[2]).toBe(0)
  })
  it('positive needs half a window, other classes and explicit negatives give negatives, rest is ignored', () => {
    const labels = [
      label('n', 'snore', 0, 1000), // windows 0 (full) and 1 (520 of 975 covered)
      label('n', 'cough', 2000, 2500), // window 4 (starts 1920: 500 covered), window 5 (100 covered)
      label('n', 'snore', 2400, 3000, { negative: true }), // window 5, 6
      label('n', 'snore', 5000, 6000, { source: 'model' }), // ignored: not a user label
    ]
    const ds = buildDataset([a], labels, ['snore', 'cough'])
    const rows = Array.from(ds.t)
    expect(rows).toEqual([0, 480, 1920, 2400]) // windows 2, 3 and 6 are unlabelled or under half covered
    const y = (t: number, c: number) => ds.M[rows.indexOf(t) * 2 + c] ? ds.Y[rows.indexOf(t) * 2 + c] : 'ignored'
    expect(y(0, 0)).toBe(1); expect(y(0, 1)).toBe(0) // snore region is not cough
    expect(y(480, 0)).toBe(1)
    expect(y(1920, 0)).toBe(0); expect(y(1920, 1)).toBe(1) // cough region is a negative for snore
    expect(y(2400, 0)).toBe(0) // explicit negative
    expect(y(2400, 1)).toBe('ignored') // 100 of 975 ms of cough: under half
  })
  it('overlapping labels of one class are not double counted', () => {
    const ds = buildDataset([analysis('n', [0])], [label('n', 'snore', 0, 300), label('n', 'snore', 100, 400, { id: 'x' })], ['snore'])
    expect(ds.rows).toBe(0) // union is 400 ms, under half
  })
})

describe('metrics', () => {
  it('average precision by hand', () => {
    expect(averagePrecision([0.9, 0.8, 0.7, 0.6], [1, 0, 1, 0])).toBeCloseTo(0.5 + 0.5 * (2 / 3), 10)
    expect(averagePrecision([0.9, 0.8], [0, 0])).toBeNull()
    expect(averagePrecision([0.5, 0.5, 0.5, 0.5], [1, 0, 1, 0])).toBeCloseTo(0.5, 10) // one tied group
  })
  it('precision recall f1 by hand', () => {
    // scores .9 .8 .7 .6 .2, labels 1 0 1 1 0, threshold .65 -> tp 2 fp 1 fn 1
    const m = metricsFor('c', [0.9, 0.8, 0.7, 0.6, 0.2], [1, 0, 1, 1, 0], 0.65)
    expect(m.precision).toBeCloseTo(2 / 3); expect(m.recall).toBeCloseTo(2 / 3); expect(m.f1).toBeCloseTo(2 / 3)
    expect(m.positives).toBe(3); expect(m.negatives).toBe(2)
  })
  it('nulls when undefined', () => {
    expect(metricsFor('c', [0.9, 0.1], [1, 1], 0.5)).toMatchObject({ precision: null, recall: null, f1: null, averagePrecision: null })
    expect(metricsFor('c', [0.1, 0.2], [0, 1], 0.9)).toMatchObject({ precision: null, recall: 0, f1: null })
  })
  it('best threshold maximises F1', () => {
    const thr = bestThreshold([0.9, 0.8, 0.4, 0.3, 0.1], [1, 1, 0, 0, 0])
    expect(thr).toBeGreaterThan(0.4); expect(thr).toBeLessThanOrEqual(0.8)
  })
})

describe('split', () => {
  it('by night with 2+ labelled nights, no night on both sides', () => {
    const ds = buildDataset(['a', 'b', 'c', 'd'].map((n, i) => synth(n, i + 1, 3).a), ['a', 'b', 'c', 'd'].flatMap(n => synth(n, 1, 3).labels), ['snore'])
    const s = makeSplit(ds, 'auto')
    expect(s.kind).toBe('by-night')
    expect(s.valNights).toEqual(['d']); expect(s.trainNights).toEqual(['a', 'b', 'c'])
    const nightsOf = (idx: Int32Array) => new Set(Array.from(idx, i => ds.night[i]))
    for (const v of nightsOf(s.val)) expect(nightsOf(s.train).has(v)).toBe(false)
  })
  it('single night uses time blocks with a guard gap', () => {
    const { a, labels } = synth('n', 1, 3)
    const ds = buildDataset([a], labels, ['snore'])
    const s = makeSplit(ds, 'auto', 30)
    expect(s.kind).toBe('by-time')
    expect(s.val.length).toBeGreaterThan(50)
    const vt = Array.from(s.val, i => ds.t[i]), tt = Array.from(s.train, i => ds.t[i])
    let minGap = Infinity
    for (const v of vt) for (const t of tt) minGap = Math.min(minGap, Math.abs(t - v))
    expect(minGap).toBeGreaterThanOrEqual(30000)
  })
})

describe('training', { timeout: 60000 }, () => {
  it('separable embeddings reach high F1 on validation and are deterministic', async () => {
    const nights = ['a', 'b', 'c'].map((n, i) => synth(n, 10 + i, 3))
    const run = () => trainBundle(nights.map(n => n.a), nights.flatMap(n => n.labels), opts)
    const m = await run()
    expect(m.split).toBe('by-night')
    for (const x of m.metrics) { expect(x.f1!).toBeGreaterThan(0.9); expect(x.averagePrecision!).toBeGreaterThan(0.95) }
    const m2 = await run()
    expect(m2.id).toBe(m.id)
    expect(m.id).toMatch(/^[0-9a-f]{64}$/)
    const P = applyModel(m, nights[0].a)
    expect(P[0 * 2 + 0]).toBeGreaterThan(0.5) // first window is a snore
  })
  it('noisy embeddings stay above chance but not perfect', async () => {
    const nights = ['a', 'b'].map((n, i) => synth(n, 30 + i, 0.35))
    const m = await trainBundle(nights.map(n => n.a), nights.flatMap(n => n.labels), { ...opts, epochs: 15, l2: 0.05 })
    const f = m.metrics.find(x => x.cls === 'snore')!
    expect(f.averagePrecision!).toBeGreaterThan(0.45)
    expect(f.f1!).toBeLessThan(0.99)
  })
  it('no leakage: validation windows never contribute to training statistics', async () => {
    const nights = ['a', 'b'].map((n, i) => synth(n, 50 + i, 3))
    const ds = buildDataset(nights.map(n => n.a), nights.flatMap(n => n.labels), ['snore'])
    const s = makeSplit(ds, ['b'])
    expect(Array.from(s.train).every(i => ds.nights[ds.night[i]] === 'a')).toBe(true)
    const h = fitHeads(ds, s.train, { ...opts, classes: ['snore'], epochs: 2 })
    const same = fitHeads(ds, s.train, { ...opts, classes: ['snore'], epochs: 2 })
    expect(Array.from(h.weights)).toEqual(Array.from(same.weights))
  })
  it('clear errors on too few examples', async () => {
    const { a, labels } = synth('n', 1, 3)
    const few = labels.filter(l => l.cls !== 'cough')
    await expect(trainBundle([a], few, { ...opts, classes: ['snore', 'cough'] })).rejects.toThrow(/"cough" has 0 positive/)
    await expect(trainBundle([a], [label('n', 'snore', 0, 3000)], { ...opts, classes: ['snore'] })).rejects.toThrow(/"snore" has \d+ positive and 0 negative/)
  })
  it('counts per class', () => {
    const { a, labels } = synth('n', 1, 3)
    const c = classCounts(buildDataset([a], labels, ['snore', 'cough']))
    expect(c[0].pos).toBeGreaterThan(300); expect(c[1].pos).toBeGreaterThan(300)
  })
})

describe('bundle files', () => {
  it('round trips and validates', async () => {
    const nights = ['a', 'b'].map((n, i) => synth(n, 70 + i, 3))
    const m = await trainBundle(nights.map(n => n.a), nights.flatMap(n => n.labels), { ...opts, classes: ['snore'], epochs: 5 })
    const text = exportBundle(m)
    const back = await importBundle(text)
    expect(back.id).toBe(m.id)
    expect(Array.from(back.weights)).toEqual(Array.from(m.weights))
    expect(back.metrics).toEqual(JSON.parse(JSON.stringify(m.metrics)))
    const j = JSON.parse(text)
    await expect(importBundle('nope')).rejects.toThrow(/not valid JSON/)
    await expect(importBundle(JSON.stringify({ ...j, format: 'x' }))).rejects.toThrow(/not an openSnorelab/)
    await expect(importBundle(JSON.stringify({ ...j, weights: j.weights.slice(4) }))).rejects.toThrow(/weights/)
    await expect(importBundle(JSON.stringify({ ...j, thresholds: [2] }))).rejects.toThrow(/thresholds/)
    await expect(importBundle(JSON.stringify({ ...j, bias: j.mean }))).rejects.toThrow(/bias/)
    await expect(importBundle(JSON.stringify({ ...j, classes: ['a', 'b'] }))).rejects.toThrow(/thresholds|weights/)
    const tampered = j.weights.slice(0, 8) + 'AAAA' + j.weights.slice(12)
    await expect(importBundle(JSON.stringify({ ...j, weights: tampered }))).rejects.toThrow(/checksum/)
  })
  it('sha-256 matches the platform implementation', async () => {
    expect(await sha256Hex(new TextEncoder().encode('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })
})

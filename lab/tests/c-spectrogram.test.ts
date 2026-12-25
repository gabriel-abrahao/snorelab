import { describe, expect, it } from 'vitest'
import { computeColumns, colorLut, fracOfFreq, freqAt, qToDb, tileSpec, tilesFor, autoRange, MAP_NAMES, type SpecParams } from '../src/dsp/spectrogram'

const tone = (n: number, f: number, a: number, from = 0, to = n) => { const x = new Float32Array(n); for (let i = from; i < to; i++) x[i] = a * Math.sin((2 * Math.PI * f * i) / 16000); return x }
const base: SpecParams = { fft: 512, hop: 128, scale: 'linear', fMin: 0, fMax: 8000, rows: 256 }
const peakRow = (q: Uint8Array, col: number, rows: number) => { let b = 0; for (let r = 0; r < rows; r++) if (q[col * rows + r] > q[col * rows + b]) b = r; return b }

describe('spectrogram', () => {
  it('puts a 1 kHz tone at 1 kHz with the right level', () => {
    const q = computeColumns(tone(16000, 1000, 0.5), 0, 100, base)
    const r = peakRow(q, 50, base.rows)
    expect(Math.abs(freqAt((r + 0.5) / base.rows, base) - 1000)).toBeLessThan(40)
    expect(qToDb(q[50 * base.rows + r])).toBeGreaterThan(-8)
    expect(qToDb(q[50 * base.rows + r])).toBeLessThan(-5)
  })
  it('puts a tone burst at the right time', () => {
    const x = tone(32000, 1000, 0.5, 16000, 17600) // 1.0 s to 1.1 s
    const q = computeColumns(x, 0, 250, { ...base, hop: 128 })
    const loud: number[] = []
    for (let c = 0; c < 250; c++) if (qToDb(q[c * base.rows + peakRow(q, c, base.rows)]) > -30) loud.push(c)
    expect((loud[0] * 128) / 16000).toBeGreaterThan(0.95)
    expect(((loud[loud.length - 1] + 1) * 128) / 16000).toBeLessThan(1.15)
  })
  it('keeps short events at coarse hop', () => {
    const x = tone(160000, 2000, 0.5, 80000, 82000)
    const q = computeColumns(x, 0, 8, { ...base, hop: 20000 })
    expect(qToDb(q[4 * base.rows + peakRow(q, 4, base.rows)])).toBeGreaterThan(-12)
  })
  it('works on mel and log scales', () => {
    for (const scale of ['mel', 'log'] as const) {
      const p = { ...base, scale, fMin: 50 }
      const r = peakRow(computeColumns(tone(8000, 1000, 0.5), 0, 20, p), 10, p.rows)
      expect(Math.abs(freqAt((r + 0.5) / p.rows, p) - 1000)).toBeLessThan(80)
      expect(fracOfFreq(freqAt(0.3, p), p)).toBeCloseTo(0.3, 6)
    }
  })
  it('colour maps are monotone in luminance', () => {
    for (const m of MAP_NAMES) {
      const l = colorLut(m), lum = (i: number) => 0.2126 * l[i * 3] + 0.7152 * l[i * 3 + 1] + 0.0722 * l[i * 3 + 2]
      expect(lum(255)).toBeGreaterThan(lum(0) + 50)
      for (let i = 1; i < 256; i++) expect(lum(i)).toBeGreaterThanOrEqual(lum(i - 1) - 2)
    }
  })
  it('chooses tile levels', () => {
    expect(tileSpec(0.1, 512, 0.875).hop).toBe(64)
    expect(tileSpec(1000, 512, 0.875).hopMs).toBe(512)
    expect(tileSpec(1e6, 512, 0.875).level).toBe(11)
    expect(tilesFor(1000, 1001, 0, 256)).toEqual([3])
    expect(tilesFor(0, 512, 0, 256)).toEqual([0, 1])
  })
  it('auto range finds a sensible window', () => {
    const t = new Uint8Array(3000).map((_, i) => (i % 300 === 0 ? 240 : 60))
    const r = autoRange([t])!
    expect(r.ceilDb).toBeGreaterThan(r.floorDb + 10)
  })
})

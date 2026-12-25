import { describe, expect, it } from 'vitest'
import { droppedPrefix, fromLevelRows, frameStartMs, gateStats, lossIn, maskRanges } from '../src/dsp/frames'
import { DEFAULT_GATE, runGate } from '../src/dsp/gate'
import { runGateFast } from '../src/dsp/gatefast'

const rows = (n: number, f: (i: number) => number) => Array.from({ length: n }, (_, i) => ({ t: 1_000_000 + (i + 1) * 1000, rms: f(i), peak: 0 }))
describe('frames and stats', () => {
  it('builds frames from the level log and keeps gaps', () => {
    const r = rows(5, () => -60); r.push(...rows(3, () => -50).map((x) => ({ ...x, t: x.t + 20000 })))
    const fs = fromLevelRows(r)
    expect(fs.levels.length).toBe(80); expect(fs.segs.length).toBe(2)
    expect(frameStartMs(fs, 0)).toBe(1_000_000); expect(frameStartMs(fs, 50)).toBe(1_020_000)
  })
  it('stats and ranges agree with the gate output', () => {
    const fs = fromLevelRows(rows(600, (i) => (i >= 200 && i < 260 ? -30 : -70)))
    const { keep } = runGate(fs.levels, { ...DEFAULT_GATE, minGapS: 5 })
    const st = gateStats(keep)
    expect(st.percentKept).toBeGreaterThan(5); expect(st.percentKept).toBeLessThan(40)
    expect(st.cuts).toBeGreaterThanOrEqual(2)
    const kept = maskRanges(fs, keep, 1), dropped = maskRanges(fs, keep, 0)
    const sum = (rs: [number, number][]) => rs.reduce((s, [a, b]) => s + b - a, 0)
    expect(sum(kept) + sum(dropped)).toBe(600_000)
    expect(sum(kept) / 100).toBe(st.kept)
    const cum = droppedPrefix(keep)
    expect(lossIn(fs, cum, 1_015_000, 1_030_000).dropped).toBeGreaterThan(50)
    expect(lossIn(fs, cum, 1_205_000, 1_210_000).dropped).toBe(0)
  })
  it('re-runs the gate on 8 hours quickly', () => {
    const n = 8 * 3600 * 10, lv = new Int16Array(n)
    for (let i = 0; i < n; i++) lv[i] = -700 + ((i * 7919) % 40) + (i % 900 < 40 ? 300 : 0)
    runGateFast(lv, DEFAULT_GATE)
    const t0 = performance.now()
    for (let k = 0; k < 5; k++) { const r = runGateFast(lv, { ...DEFAULT_GATE, thresholdDb: 6 + k }); gateStats(r.keep); maskRanges({ levels: lv, segs: [{ startMs: 0, from: 0, n }], approx: false }, r.keep, 0) }
    const per = (performance.now() - t0) / 5
    console.log('8 h gate+stats ms', per.toFixed(1))
    expect(per).toBeLessThan(200)
  })
})

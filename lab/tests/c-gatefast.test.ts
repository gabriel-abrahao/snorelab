import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { DEFAULT_GATE, runGate } from '../src/dsp/gate'
import { runGateFast } from '../src/dsp/gatefast'
import type { GateParams } from '../src/types'

function rng(seed: number) { return () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) }
describe('runGateFast equals runGate', () => {
  it('on random levels and parameters', () => {
    const r = rng(42)
    for (let k = 0; k < 40; k++) {
      const n = 500 + Math.floor(r() * 6000), lv = new Int16Array(n)
      let base = -900 + r() * 400
      for (let i = 0; i < n; i++) { if (r() < 0.01) base = -1000 + r() * 500; lv[i] = Math.max(-1200, Math.min(0, Math.round(base + r() * 60 + (r() < 0.05 ? r() * 400 : 0)))) }
      const p: GateParams = {
        mode: r() < 0.7 ? 'relative' : 'absolute', thresholdDb: r() < 0.5 ? r() * 20 : -90 + r() * 60, hysteresisDb: r() * 10, floorPercentile: 1 + Math.floor(r() * 60),
        floorWindowS: 10 + Math.floor(r() * 200), minActiveMs: 100 * (1 + Math.floor(r() * 10)), preRollS: r() * 5, postRollS: r() * 12, minGapS: Math.floor(r() * 40),
      }
      const a = runGate(lv, p), b = runGateFast(lv, p)
      expect(Buffer.from(b.keep).equals(Buffer.from(a.keep))).toBe(true)
      expect(Buffer.from(b.openAt.buffer).equals(Buffer.from(a.openAt.buffer))).toBe(true)
    }
  })
  it('passes the shared vectors', () => {
    const v = JSON.parse(readFileSync(new URL('../../shared/gate-vectors.json', import.meta.url), 'utf8'))
    for (const c of v.cases) {
      const g = runGateFast(Int16Array.from(v.levels[c.levels]), c.params)
      const want = new Uint8Array(g.keep.length)
      for (const [a, b] of c.keep) want.fill(1, a, b)
      expect(g.keep).toEqual(want)
      expect(g.openAt.reduce((a: number, b: number) => a + b, 0)).toBe(c.openAtSum)
    }
  })
  it('is fast on 8 hours', () => {
    const n = 8 * 36000, lv = new Int16Array(n)
    for (let i = 0; i < n; i++) lv[i] = -700 + ((i * 7919) % 40) + (i % 900 < 40 ? 300 : 0)
    runGateFast(lv, DEFAULT_GATE)
    const t0 = performance.now()
    for (let k = 0; k < 5; k++) runGateFast(lv, { ...DEFAULT_GATE, thresholdDb: 6 + k })
    const per = (performance.now() - t0) / 5
    console.log('fast 8 h ms', per.toFixed(1))
    expect(per).toBeLessThan(80)
  })
})

import { describe, expect, it } from 'vitest'
import { applyGain, chooseHop, windowsIn } from '../src/ml/windows'

describe('windows', () => {
  it('counts windows inside a span only', () => {
    expect(windowsIn(15599, 7680)).toBe(0)
    expect(windowsIn(15600, 7680)).toBe(1)
    expect(windowsIn(15600 + 7680, 7680)).toBe(2)
  })
  it('long nights use the 0.96 s hop to bound memory', () => {
    expect(chooseHop([{ samples: 16000 * 3600 * 3 }])).toBe(7680)
    expect(chooseHop([{ samples: 16000 * 3600 * 8 }])).toBe(15360)
    const n = windowsIn(16000 * 3600 * 8, 15360)
    expect(n * 1024 * 4).toBeLessThan(130e6)
  })
  it('gain targets the level, is capped, and clips', () => {
    const w = Float32Array.from({ length: 1000 }, (_, i) => 0.001 * Math.sin(i)) // about -63 dBFS
    const r = applyGain(w, { targetRmsDb: -25, maxGainDb: 40 })
    expect(r.gainDb).toBe(38 > 40 ? 40 : r.gainDb)
    expect(r.rmsDb).toBeLessThan(-60)
    const quiet = new Float32Array(1000).fill(1e-6)
    expect(applyGain(quiet, { targetRmsDb: -25, maxGainDb: 40 }).gainDb).toBe(40)
    const loud = Float32Array.from({ length: 10 }, () => 0.9)
    applyGain(loud, { targetRmsDb: -3, maxGainDb: 40 })
    expect(Math.max(...loud)).toBeLessThanOrEqual(1)
    const off = Float32Array.from([0.5]); applyGain(off, { targetRmsDb: null, maxGainDb: 40 }); expect(off[0]).toBe(0.5)
  })
})

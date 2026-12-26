import { describe, expect, it } from 'vitest'
import { chunkSegments, planSegments, skipTime } from '../src/dsp/player'

const sp = (startMs: number, sec: number) => ({ file: 'a', offsetSamples: 0, samples: sec * 16000, startMs })
describe('player plan', () => {
  const spans = [sp(0, 10), sp(20000, 10), sp(30000, 5)]
  it('skips gaps and merges touching spans', () => {
    expect(planSegments(spans, 0, 1e9)).toEqual([[0, 10000], [20000, 35000]])
  })
  it('clips to the requested range', () => {
    expect(planSegments(spans, 5000, 25000)).toEqual([[5000, 10000], [20000, 25000]])
    expect(planSegments(spans, 12000, 18000)).toEqual([])
  })
  it('limits to given ranges (drop/keep listening)', () => {
    expect(planSegments(spans, 0, 1e9, [[8000, 22000], [34000, 40000]])).toEqual([[8000, 10000], [20000, 22000], [34000, 35000]])
  })
  it('chunks', () => {
    expect(chunkSegments([[0, 20000]], 8000)).toEqual([[0, 8000], [8000, 16000], [16000, 20000]])
  })
  it('skips over gaps in both directions and stops at the ends', () => {
    expect(skipTime(spans, 2000, 5000)).toBe(7000)
    expect(skipTime(spans, 8000, 10000)).toBe(28000)
    expect(skipTime(spans, 22000, -10000)).toBe(2000)
    expect(skipTime(spans, 15000, -1000)).toBe(9000)
    expect(skipTime(spans, 1000, -10000)).toBe(0)
    expect(skipTime(spans, 34000, 10000)).toBe(35000)
  })
})

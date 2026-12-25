import { describe, expect, it } from 'vitest'
import { breathingRate, candidateLabels, confirmLabel, rejectLabel, replaceCandidates, screenNight } from '../src/ml/screening'
import { findEvents, replaceSuggestions, suggestLabels, suggestId, uncertainty } from '../src/ml/suggest'
import { analysis, label, levels, starts } from './b-util'
import type { Label } from '../src/types'

const T0 = 1_800_000_000_000
const sec = (s: number) => T0 + s * 1000

/** Snoring bursts of 3 s every 5 s up to `to`. */
function bursts(from: number, to: number, cls = 'snoring'): Label[] {
  const out: Label[] = []
  for (let s = from; s + 3 <= to; s += 5) out.push(label('n', cls, sec(s), sec(s + 3), { source: 'model', id: `${cls}${s}` }))
  return out
}

describe('screening', () => {
  // 1 h of audio, but audio is missing from 1200 s to 1300 s (dropped silence).
  const gapMs: [number, number] = [sec(1200), sec(1300)]
  const a = analysis('n', starts(T0, 3600, [gapMs]))
  const lv = levels(T0, 3600, t => (t > gapMs[0] && t <= gapMs[1]) || (t - T0) % 1000 === 0 && false ? -75 : -60)

  it('lists a pause between snores, flags a gasp ending, ignores gaps and short pauses', () => {
    const labels = [
      ...bursts(0, 600),
      // 600..625 pause (25 s), then a gasp and snoring again
      label('n', 'gasp', sec(625), sec(626), { source: 'model', id: 'g' }),
      ...bursts(626, 1200),
      // audio missing 1200..1300: not a pause. After the gap snoring resumes.
      ...bursts(1300, 1800),
      // 1800..1806: 6 s only, below 10 s
      ...bursts(1806, 3000),
    ]
    const r = screenNight(a, lv, labels)
    expect(r.candidates).toHaveLength(1) // only the 25 s pause: 2 s between bursts and the 6 s stretch are too short
    const c = r.candidates.find(x => Math.abs(x.startMs - sec(603)) < 1500) ?? r.candidates[0]
    expect(c.durationS).toBeGreaterThanOrEqual(22)
    expect(c.endedBy).toBe('gasp')
    expect(c.reasons.join(' ')).toMatch(/gasp/)
    expect(r.candidates.every(x => x.endMs <= gapMs[0] || x.startMs >= gapMs[1])).toBe(true)
    expect(r.candidatesPerHour).toBeCloseTo(r.candidates.length / (r.audioMs / 3.6e6), 6)
    expect(r.audioMs / 1000).toBeGreaterThan(3490); expect(r.audioMs / 1000).toBeLessThan(3502)
  })
  it('the recording gap is not a pause even with snoring on both sides', () => {
    const labels = [...bursts(1000, 1200), ...bursts(1300, 1500)]
    const r = screenNight(a, lv, labels)
    expect(r.candidates).toHaveLength(0)
  })
  it('snoring time, share, loudness and hourly rows', () => {
    const labels = bursts(0, 3000)
    const r = screenNight(a, lv, labels)
    expect(r.snoringMs).toBeGreaterThan(1700e3); expect(r.snoringMs).toBeLessThan(1900e3)
    expect(r.snoringShare!).toBeCloseTo(r.snoringMs / r.audioMs, 6)
    expect(r.loudness!.p50).toBe(-60)
    expect(r.hourly).toHaveLength(1)
    expect(r.hourly[0].audioMin).toBeCloseTo(r.audioMs / 60000, 3)
  })
  it('long quiet stretches are counted apart, speech inside lowers confidence', () => {
    const labels = [...bursts(0, 300), ...bursts(500, 600)] // 200 s quiet
    const r = screenNight(a, lv, labels)
    expect(r.candidates).toHaveLength(0)
    expect(r.quietStretches.count).toBe(1)
    const withSpeech = screenNight(a, lv, [...bursts(0, 300), ...bursts(330, 600), label('n', 'speech', sec(305), sec(320), { source: 'model' })])
    expect(withSpeech.candidates[0].confidence).toBe('low')
  })
  it('breathing rate from a periodic envelope', () => {
    const fs = 10, env = Float32Array.from({ length: 600 }, (_, i) => -50 + 10 * Math.sin((2 * Math.PI * i) / (fs * 4.2)))
    const r = breathingRate(env, fs)!
    expect(r.rate).toBeCloseTo(60 / 4.2, 0)
    expect(r.strength).toBeGreaterThan(0.8)
    expect(breathingRate(Float32Array.from({ length: 600 }, () => -50), fs)).toBeNull()
  })
  it('candidate labels: stable ids, rule source, confirm and reject, rerun keeps judged ones', () => {
    const c = screenNight(a, lv, [...bursts(0, 600), ...bursts(630, 900)]).candidates
    const fresh = candidateLabels('n', c)
    expect(fresh[0]).toMatchObject({ source: 'rule', cls: 'apnea', nightId: 'n' })
    expect(candidateLabels('n', c)[0].id).toBe(fresh[0].id)
    expect(confirmLabel(fresh[0])).toMatchObject({ source: 'user', negative: undefined })
    expect(rejectLabel(fresh[0])).toMatchObject({ source: 'user', negative: true })
    const re = replaceCandidates([rejectLabel(fresh[0])], fresh)
    expect(re.put).toHaveLength(0)
    const old = replaceCandidates(fresh, [])
    expect(old.remove).toEqual(fresh.map(l => l.id))
  })
})

describe('suggestions', () => {
  it('hysteresis, merging and minimum duration', () => {
    const st = Array.from({ length: 40 }, (_, i) => i * 480)
    const p = new Float32Array(40)
    p.fill(0.8, 3, 9) // run 1
    p[9] = 0.2 // hysteresis low is 0.18 -> still above, continues; then drops
    p[10] = 0.1
    p.fill(0.8, 11, 15) // run 2, one window apart from run 1: merged
    p.fill(0.8, 25, 26) // single window: too short
    p.fill(0.8, 30, 34)
    const ev = findEvents(st, p, 0.3, { minDurationMs: 1400, mergeGapMs: 1000, hysteresis: 0.6 })
    expect(ev.map(e => [e.startMs, e.endMs])).toEqual([[3 * 480, 14 * 480 + 975], [30 * 480, 33 * 480 + 975]])
  })
  it('does not cross recording gaps', () => {
    const st = [0, 480, 960, 5000, 5480, 5960]
    const ev = findEvents(st, [0.9, 0.9, 0.9, 0.9, 0.9, 0.9], 0.3, { minDurationMs: 1400, mergeGapMs: 1000, hysteresis: 0.6 })
    expect(ev).toHaveLength(2)
  })
  it('zero-shot labels use YAMNet columns, stable ids, and skip user labels', () => {
    const st = Array.from({ length: 20 }, (_, i) => i * 480)
    const a = analysis('n', st)
    for (let i = 4; i < 12; i++) a.scores[i * 7 + 0] = 0.9 // snoring column
    const l = suggestLabels(a, null)
    expect(l).toHaveLength(1)
    expect(l[0]).toMatchObject({ cls: 'snoring', source: 'model', startMs: 4 * 480, score: expect.closeTo(0.9, 5) })
    expect(l[0].id).toBe(suggestId('n', 'snoring', 4 * 480))
    expect(suggestLabels(a, null)[0].id).toBe(l[0].id) // re-running gives the same id
    expect(suggestLabels(a, null, { labels: [label('n', 'snoring', 2000, 3000)] })).toHaveLength(0)
    const rep = replaceSuggestions([{ ...l[0], id: 'old' }], l)
    expect(rep.remove).toEqual(['old'])
  })
  it('uncertainty ranks scores near the threshold first and skips labelled windows', () => {
    const st = Array.from({ length: 4 }, (_, i) => i * 480)
    const a = analysis('n', st)
    ;[0.95, 0.2, 0.02, 0.19].forEach((v, i) => { a.scores[i * 7] = v })
    const u = uncertainty(a, null)
    expect(u[0].index).toBe(1) // exactly at the threshold
    expect(u[1].index).toBe(3)
    expect(u.at(-1)!.index).toBe(0) // 0.95 is far above the threshold
    expect(uncertainty(a, null, { labels: [label('n', 'snoring', 480, 1000)] }).some(x => x.index === 1)).toBe(false)
  })
})

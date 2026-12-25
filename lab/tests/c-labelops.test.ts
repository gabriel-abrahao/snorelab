import { describe, expect, it } from 'vitest'
import { History, apply, dragLabel, neighbour, newLabel, accepted, rejected, type Sink } from '../src/ui/night/labelops'
import { clampView, fitRange, timeTicks, zoomAt, xToT, tToX } from '../src/ui/night/viewport'
import type { Label } from '../src/types'

const mem = () => {
  const m = new Map<string, Label>()
  const s: Sink = { putLabels: async (l) => l.forEach((x) => m.set(x.id, x)), deleteLabels: async (ids) => ids.forEach((i) => m.delete(i)) }
  return { m, s }
}
describe('labels', () => {
  it('undo and redo create, edit, delete', async () => {
    const { m, s } = mem(), h = new History()
    const l = newLabel('n', 100, 200, 'snore')
    await apply({ name: 'tag', items: [{ after: l }] }, true, s); h.push({ name: 'tag', items: [{ after: l }] })
    expect(m.size).toBe(1)
    const l2 = { ...l, cls: 'breath' }
    await apply({ name: 'edit', items: [{ before: l, after: l2 }] }, true, s); h.push({ name: 'edit', items: [{ before: l, after: l2 }] })
    expect(m.get(l.id)!.cls).toBe('breath')
    await h.undo(s); expect(m.get(l.id)!.cls).toBe('snore')
    await h.undo(s); expect(m.size).toBe(0)
    await h.redo(s); expect(m.size).toBe(1)
    expect(h.canRedo).toBe(true)
    h.push({ name: 'x', items: [{ before: l }] }); expect(h.canRedo).toBe(false)
  })
  it('accept and reject', () => {
    const l = { ...newLabel('n', 0, 1, 'snore'), source: 'model' as const, score: 0.8 }
    expect(accepted(l).source).toBe('user'); expect(rejected(l).negative).toBe(true)
  })
  it('drags labels within limits', () => {
    const l = newLabel('n', 1000, 2000, 'a')
    expect(dragLabel(l, 'start', 5000, 0, 10000).startMs).toBe(1950)
    expect(dragLabel(l, 'end', -5000, 0, 10000).endMs).toBe(1050)
    expect(dragLabel(l, 'move', 99999, 0, 5000)).toMatchObject({ startMs: 4000, endMs: 5000 })
  })
  it('navigates', () => {
    const ls = [500, 100, 900].map((t) => newLabel('n', t, t + 50, 'a'))
    expect(neighbour(ls, 100, 1)!.startMs).toBe(500)
    expect(neighbour(ls, 500, -1)!.startMs).toBe(100)
    expect(neighbour(ls, 900, 1)).toBeUndefined()
  })
})
describe('viewport', () => {
  it('zoom keeps the anchor fixed', () => {
    const v = zoomAt({ t0: 0, t1: 1000 }, 250, 0.5, 0, 10000)
    expect(xToT(tToX(250, v, 800), v, 800)).toBeCloseTo(250)
    expect(v.t0).toBeCloseTo(125); expect(v.t1 - v.t0).toBeCloseTo(500)
  })
  it('clamps', () => {
    expect(clampView({ t0: -5, t1: 5 }, 0, 100)).toEqual({ t0: 0, t1: 250 })
    expect(clampView({ t0: 9000, t1: 12000 }, 0, 10000)).toEqual({ t0: 7000, t1: 10000 })
    expect(fitRange({ t0: 0, t1: 1000 }, 4000, 6000, 0, 10000)).toEqual({ t0: 3400, t1: 6600 })
  })
  it('ticks', () => {
    const t = timeTicks({ t0: 1_700_000_000_000, t1: 1_700_000_060_000 }, 8)
    expect(t.length).toBeGreaterThan(3); expect(t.length).toBeLessThan(20)
  })
})

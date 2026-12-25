import { afterEach, describe, expect, it, vi } from 'vitest'
import { sha256Hex } from '../src/core/util'
import type { FullStore } from '../src/core/store'
import { buildManifest, diffNights, flow, SyncSession } from '../src/sync/protocol'
import { memoryPair } from '../src/sync/transport'
import type { Label, ModelBundle, Night } from '../src/types'
import { newStore } from './a-helpers'

const rnd = (n: number, seed: number) => { const a = new Uint8Array(n); let s = seed; for (let i = 0; i < n; i++) { s = (s * 1103515245 + 12345) >>> 0; a[i] = s >>> 24 } return a }
async function addNight(st: FullStore, id: string, files: Record<string, Uint8Array>, startMs = 1796507512000) {
  const list = []
  for (const [name, d] of Object.entries(files)) { await st.writeFile(id, name, new Blob([d as BlobPart])); list.push({ name, size: d.length }) }
  const n: Night = { id, startMs, endMs: startMs + 60000, device: 'Pixel', origin: 'stored', files: list, spans: [{ file: 'seg_001.ogg', offsetSamples: 0, samples: 16000, startMs }], note: '', updatedAt: 0 }
  await st.saveNight(n)
}
const lbl = (id: string, nightId: string, t = 0): Label => ({ id, nightId, startMs: 1, endMs: 2, cls: 'snore', source: 'user', updatedAt: t })
async function connect(a: FullStore, b: FullStore) {
  const [ta, tb] = memoryPair()
  const sa = new SyncSession(ta, a), sb = new SyncSession(tb, b)
  await Promise.all([sa.start(), sb.start()])
  await until(() => !!sa.state.peer && !!sb.state.peer)
  return { sa, sb }
}
async function until(f: () => boolean, ms = 8000) { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 5)) } }
const hashOf = async (st: FullStore, id: string, name: string) => sha256Hex(await (await st.readFile(id, name)).arrayBuffer())
const model = (id: string, t: number): ModelBundle => ({ id, name: 'm', createdAt: 1, updatedAt: t, backbone: 'yamnet-1', preprocess: { targetRmsDb: -25, maxGainDb: 40 }, classes: ['snore'], mean: new Float32Array([1, 2]), std: new Float32Array([3, 4]), weights: new Float32Array([0.1, 0.2]), bias: new Float32Array([0.5]), thresholds: [0.5], trainNights: [], valNights: [], split: 'none', metrics: [] })

afterEach(() => { delete (globalThis as Record<string, unknown>).SnoreLabNative; vi.unstubAllGlobals() })
describe('sync protocol over an in-memory pair', () => {
  it('sends and gets nights, labels, models and settings both ways with matching hashes', async () => {
    const a = newStore(), b = newStore()
    const big = rnd(300_000, 1), small = rnd(1234, 2), empty = new Uint8Array(0)
    await addNight(a, 'A_night', { 'seg_001.ogg': big, 'levels.csv': small, 'events.log': empty })
    await addNight(b, 'B_night', { 'seg_001.ogg': rnd(70_000, 3), 'levels.csv': small }, 1796600000000)
    await a.putLabels([lbl('a1', 'A_night'), lbl('a2', 'A_night')]); await b.putLabels([lbl('b1', 'B_night')])
    await a.putModel(model('mA', 0)); await a.saveSettings({ activeModelId: 'mA' })
    const { sa, sb } = await connect(a, b)
    const rows = diffNights(sa.state.local!, sa.state.peer!)
    expect(rows.map((r) => [r.id, !!r.here, !!r.there])).toEqual([['B_night', false, true], ['A_night', true, false]])

    await sa.transfer({ nights: ['A_night', 'B_night'], models: ['mA'], settings: true }, 'both')
    await until(() => !sb.state.busy && sb.state.peer?.nights.length === 2 && sa.state.peer?.nights.length === 2)
    for (const [id, name] of [['A_night', 'seg_001.ogg'], ['A_night', 'levels.csv'], ['A_night', 'events.log'], ['B_night', 'seg_001.ogg']] as const) {
      const [from, to] = id === 'A_night' ? [a, b] : [b, a]
      expect(await hashOf(to, id, name)).toBe(await hashOf(from, id, name))
    }
    const got = (await b.night('A_night'))!
    expect(got.origin).toBe('stored'); expect(got.files.map((f) => f.name).sort()).toEqual(['events.log', 'levels.csv', 'seg_001.ogg']); expect(got.spans).toHaveLength(1)
    expect((await b.labels('A_night')).map((l) => l.id).sort()).toEqual(['a1', 'a2']); expect((await a.labels('B_night')).map((l) => l.id)).toEqual(['b1'])
    expect((await b.models()).map((m) => m.id)).toEqual(['mA']); expect(Array.from((await b.models())[0].weights)).toEqual([Math.fround(0.1), Math.fround(0.2)])
    expect((await b.settings()).activeModelId).toBe('mA')
    const ra = diffNights(await buildManifest(a), await buildManifest(b))
    expect(ra.every((r) => r.same)).toBe(true)
    sa.close()
  }, 20000)

  it('skips complete files, resumes after cancel, and rejects corrupted data', async () => {
    const a = newStore(), b = newStore()
    await addNight(a, 'N1', { 'seg_001.ogg': rnd(100_000, 5), 'seg_002.ogg': rnd(100_000, 6), 'levels.csv': rnd(100, 7) })
    await b.writeFile('N1', 'seg_001.ogg', new Blob([(await a.readFile('N1', 'seg_001.ogg')) as Blob]))
    await b.saveNight({ ...(await a.night('N1'))!, files: [{ name: 'seg_001.ogg', size: 100_000 }], updatedAt: 0 })
    const { sa, sb } = await connect(a, b)
    const f = flow(sa.state.local!, sa.state.peer!, 'N1')
    expect(f.files.map((x) => x.name).sort()).toEqual(['levels.csv', 'seg_002.ogg']); expect(f.bytes).toBe(100_100)
    await sa.transfer({ nights: ['N1'], models: [], settings: false }, 'send')
    await until(() => (sb.state.peer?.nights.length ?? 0) > 0 && sb.state.local?.nights[0]?.files.length === 3)
    expect(await hashOf(b, 'N1', 'seg_002.ogg')).toBe(await hashOf(a, 'N1', 'seg_002.ogg'))
    expect(sa.state.out.total).toBe(100_100)

    // cancel in the middle, then resume
    const c = newStore(), d = newStore()
    await addNight(c, 'N2', { 'seg_001.ogg': rnd(50_000, 8), 'seg_002.ogg': rnd(8_000_000, 9), 'seg_003.ogg': rnd(50_000, 10) })
    const { sa: sc, sb: sd } = await connect(c, d)
    const run = sc.transfer({ nights: ['N2'], models: [], settings: false }, 'send')
    await until(() => sc.state.out.filesDone >= 1 && sc.state.out.bytes > 100_000)
    sc.cancel()
    await expect(run).rejects.toThrow(/Cancelled/)
    await until(() => !sd.state.inc.active || true)
    await new Promise((r) => setTimeout(r, 100))
    const part = await d.night('N2')
    expect(part?.files.map((x) => x.name)).toEqual(['seg_001.ogg'])
    await sc.refresh(); await until(() => sd.state.peer !== null)
    await sc.transfer({ nights: ['N2'], models: [], settings: false }, 'send')
    expect(sc.state.out.total).toBe(8_050_000)
    await until(() => sd.state.local?.nights[0]?.files.length === 3)
    expect(await hashOf(d, 'N2', 'seg_002.ogg')).toBe(await hashOf(c, 'N2', 'seg_002.ogg'))
    expect((await d.night('N2'))!.files).toHaveLength(3)
  }, 30000)

  it('a corrupted file is rejected and never committed', async () => {
    const a = newStore(), b = newStore()
    await addNight(a, 'N3', { 'seg_001.ogg': rnd(200_000, 11) })
    const [ta, tb] = memoryPair()
    let flipped = false
    const origSend = ta.send.bind(ta)
    ta.send = (d) => { if (typeof d !== 'string' && !flipped && d.length > 1000) { flipped = true; d = d.slice(); d[100] ^= 1 } return origSend(d) }
    const sa = new SyncSession(ta, a), sb = new SyncSession(tb, b)
    await Promise.all([sa.start(), sb.start()]); await until(() => !!sa.state.peer)
    await expect(sa.transfer({ nights: ['N3'], models: [], settings: false }, 'send')).rejects.toThrow(/checksum/)
    expect(await b.fileSize('N3', 'seg_001.ogg')).toBeUndefined()
  })

  it('never overwrites a native night and rejects hostile input', async () => {
    const a = newStore(), b = newStore()
    await addNight(a, 'N4', { 'seg_001.ogg': rnd(5000, 12), 'levels.csv': rnd(50, 13) })
    ;(globalThis as Record<string, unknown>).SnoreLabNative = { version: () => '1' }
    vi.stubGlobal('fetch', async (u: string) => (u.endsWith('nights.json') ? Response.json([{ id: 'N4', files: [{ name: 'seg_001.ogg', size: 9 }], recording: false }]) : new Response('123456789')))
    const nat: Night = { ...(await a.night('N4'))!, origin: 'native', files: [{ name: 'seg_001.ogg', size: 9 }], note: 'mine', updatedAt: 5 }
    await b.mergeNight(nat)
    const { sa, sb } = await connect(a, b)
    await sa.transfer({ nights: ['N4'], models: [], settings: false }, 'send')
    await new Promise((r) => setTimeout(r, 100))
    expect(await b.fileSize('N4', 'seg_001.ogg')).toBeUndefined(); expect(await b.fileSize('N4', 'levels.csv')).toBeUndefined()
    expect((await b.rawNights())[0]).toMatchObject({ origin: 'native', files: [{ name: 'seg_001.ogg', size: 9 }] })
    // a native night can be sent
    await expect(sb.transfer({ nights: ['N4'], models: [], settings: false }, 'send')).resolves.toBeUndefined()

    // hostile peer: path traversal name in a night description
    const [ta, tb] = memoryPair()
    const victim = new SyncSession(tb, newStore()); await victim.start()
    const sendRaw = (o: unknown) => ta.send(JSON.stringify(o))
    const bad = { id: 'x', startMs: 1, endMs: 2, device: '', origin: 'stored', files: [{ name: '../evil', size: 3 }], spans: [], note: '', updatedAt: 1 }
    await sendRaw({ t: 'night', run: 'r', meta: bad })
    await until(() => victim.state.error !== '')
    expect(victim.state.error).toMatch(/invalid/)
  }, 20000)
})

describe('merge rules', () => {
  it('labels, models and settings are last-writer-wins with tombstones', async () => {
    const a = newStore(), b = newStore()
    await addNight(a, 'N5', { 'seg_001.ogg': rnd(100, 1) }); await addNight(b, 'N5', { 'seg_001.ogg': rnd(100, 1) })
    await a.putLabels([lbl('l1', 'N5')]); await new Promise((r) => setTimeout(r, 3)); await b.putLabels([{ ...lbl('l1', 'N5'), cls: 'cough' }]) // b newer
    await a.putLabels([lbl('l2', 'N5')]); await new Promise((r) => setTimeout(r, 3)); await b.mergeLabels(await a.rawLabels()); await b.deleteLabels(['l2']) // delete after copy
    const { sa, sb } = await connect(a, b)
    await sa.transfer({ nights: ['N5'], models: [], settings: false }, 'both')
    await until(() => !sb.state.busy)
    const la = await a.labels('N5'), lb = await b.labels('N5')
    expect(la.map((l) => [l.id, l.cls])).toEqual([['l1', 'cough']]); expect(lb.map((l) => [l.id, l.cls])).toEqual([['l1', 'cough']])
    expect(await a.mergeModel(model('m', 10))).toBe(true); expect(await a.mergeModel(model('m', 5))).toBe(false); expect(await a.mergeModel(model('m', 10))).toBe(false)
    await a.deleteModel('m')
    const m1 = await buildManifest(a)
    expect(m1.models[0].deleted).toBe(true); expect(m1.models[0].updatedAt).toBeGreaterThan(11)
  })
  it('clearing a night on one device keeps the copy and tags on the other, and it can be fetched back', async () => {
    const phone = newStore(), pc = newStore()
    await addNight(phone, 'N6', { 'seg_001.ogg': rnd(3000, 3) })
    await phone.putLabels([lbl('l6', 'N6')])
    const { sa, sb } = await connect(phone, pc)
    const sel = { nights: ['N6'], models: [], settings: false }
    await sa.transfer(sel, 'send'); await until(() => !sb.state.busy)
    await phone.deleteNight('N6')
    await sa.refresh(); await until(() => sb.state.peer?.nights[0]?.deleted === true)
    await sa.transfer(sel, 'send'); await sb.transfer(sel, 'get'); await until(() => !sa.state.busy)
    expect(await pc.nights()).toHaveLength(1)
    expect(await pc.fileSize('N6', 'seg_001.ogg')).toBe(3000)
    expect(await pc.labels('N6')).toHaveLength(1)
    expect(await phone.nights()).toEqual([])
    await sa.transfer(sel, 'both'); await until(() => !sb.state.busy)
    expect(await phone.fileSize('N6', 'seg_001.ogg')).toBe(3000)
    expect(await phone.labels('N6')).toHaveLength(1)
    expect(await pc.labels('N6')).toHaveLength(1)
  })
})

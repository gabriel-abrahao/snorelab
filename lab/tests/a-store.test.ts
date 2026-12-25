import { zipSync, strToU8 } from 'fflate'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDemoNight, DEMO_ID } from '../src/core/demo'
import { exportBackup, exportNights, restoreBackup } from '../src/core/export'
import { importFiles } from '../src/core/import'
import { saveFile } from '../src/core/native'
import { DEFAULT_CLASSES } from '../src/core/store'
import type { Label, ModelBundle } from '../src/types'
import { newStore, ogg } from './a-helpers'

const T0 = 1796507512000
const file = (b: BlobPart, name: string) => new File([b], name)
const zipOf = (files: Record<string, Uint8Array | string>) => {
  const o: Record<string, Uint8Array> = {}
  for (const [k, v] of Object.entries(files)) o[k] = typeof v === 'string' ? strToU8(v) : v
  return file(zipSync(o) as BlobPart, 'night.zip')
}
const label = (id: string, nightId: string, cls = 'snore'): Label => ({ id, nightId, startMs: T0, endMs: T0 + 2000, cls, source: 'user', updatedAt: 0 })
const nightFiles = (dir = '2026-12-05_225151') => ({
  [`${dir}/seg_001.ogg`]: ogg(48000 * 5 + 312), [`${dir}/levels.csv`]: `unix_ms,rms_dbfs,peak_dbfs\n${T0 + 1000},-70,-60\n`,
  [`${dir}/events.log`]: `${T0},segment_open seg_001.ogg\n`, [`${dir}/session.json`]: JSON.stringify({ started_unix_ms: T0 - 300, device: 'Pixel' }),
})
afterEach(() => { delete (globalThis as Record<string, unknown>).SnoreLabNative; vi.unstubAllGlobals() })

describe('store', () => {
  it('defaults, settings merge, ontology', async () => {
    const st = newStore()
    const s = await st.settings()
    expect(s.classes.map((c) => c.id)).toEqual(['breathing', 'snore', 'gasp', 'cough', 'speech', 'movement', 'ambient', 'other', 'apnea'])
    expect(new Set(DEFAULT_CLASSES.map((c) => c.color)).size).toBe(9); expect(new Set(DEFAULT_CLASSES.map((c) => c.key)).size).toBe(9)
    expect(s.preprocess).toEqual({ targetRmsDb: -25, maxGainDb: 40 }); expect(s.updatedAt).toBe(0)
    const s2 = await st.saveSettings({ activeModelId: 'm' })
    expect(s2.updatedAt).toBeGreaterThan(0); expect((await st.settings()).activeModelId).toBe('m')
  })
  it('labels: soft delete, per-night query, updatedAt', async () => {
    const st = newStore()
    await st.putLabels([label('a', 'n1'), label('b', 'n2')])
    expect((await st.labels('n1')).map((l) => l.id)).toEqual(['a'])
    await st.deleteLabels(['a'])
    expect(await st.labels('n1')).toEqual([]); expect((await st.rawLabels()).find((l) => l.id === 'a')?.deleted).toBe(true)
  })
  it('files, subscribe, and deleting a night removes files, analysis and labels', async () => {
    const st = newStore()
    await importFiles([zipOf(nightFiles())], st)
    const [n] = await st.nights()
    expect(n.id).toBe('2026-12-05_225151'); expect(await (await st.readFile(n.id, 'session.json')).text()).toContain('Pixel')
    expect(await st.levels(n.id)).toHaveLength(1)
    await st.putLabels([label('a', n.id)])
    await st.putAnalysis({ nightId: n.id, preprocess: { targetRmsDb: null, maxGainDb: 0 }, startMs: new Float64Array(1), rmsDb: new Float32Array(1), scores: new Float32Array(7), embeddings: new Float32Array(1024) })
    const seen: string[] = []; st.subscribe((c) => seen.push(c.kind))
    await st.deleteNight(n.id)
    expect(await st.nights()).toEqual([]); expect(await st.night(n.id)).toBeUndefined()
    await expect(st.readFile(n.id, 'seg_001.ogg')).rejects.toThrow()
    expect(await st.analysis(n.id)).toBeUndefined(); expect(await st.labels(n.id)).toEqual([])
    expect((await st.rawNights())[0]).toMatchObject({ deleted: true, files: [] }); expect(seen).toContain('night')
  })
  it('rejects bad file names', async () => {
    const st = newStore()
    await expect(st.writeFile('ok', '../x', new Blob(['x']))).rejects.toThrow()
    await expect(st.readFile('a/b', 'x')).rejects.toThrow()
  })
  it('native nights: listed with origin native, read through fetch, files never overwritten', async () => {
    const st = newStore()
    const files = nightFiles('2026-12-05_225151')
    const body = (n: string) => files[`2026-12-05_225151/${n}`] as Uint8Array | string
    ;(globalThis as Record<string, unknown>).SnoreLabNative = { version: () => '1' }
    vi.stubGlobal('fetch', async (url: string) => {
      if (url === '/native/nights.json') return Response.json([
        { id: '2026-12-05_225151', files: Object.keys(files).map((k) => ({ name: k.split('/')[1], size: 10 })), recording: false },
        { id: '2026-12-06_000000', files: [], recording: true },
      ])
      const name = decodeURIComponent(url.split('/').pop()!)
      return new Response(body(name) as BodyInit)
    })
    const list = await st.nights()
    expect(list).toHaveLength(1); expect(list[0]).toMatchObject({ id: '2026-12-05_225151', origin: 'native' }); expect(list[0].spans).toHaveLength(1)
    expect(await (await st.readFile(list[0].id, 'events.log')).text()).toContain('segment_open')
    const r = await importFiles([zipOf(nightFiles())], st)
    expect(r.skipped.length).toBeGreaterThan(0)
    await st.putLabels([label('x', list[0].id)])
    expect((await st.labels(list[0].id)).length).toBe(1)
  })
  it('saveFile falls back to a download link', async () => {
    const clicks: string[] = []
    vi.stubGlobal('document', { createElement: () => ({ download: '', click() { clicks.push(this.download) }, remove() {}, style: {} }), body: { append() {} } })
    await saveFile('x.zip', new Blob(['x']))
    expect(clicks).toEqual(['x.zip'])
  })
})

describe('import and export', () => {
  it('zip round trip keeps labels and note, re-import neither duplicates nor loses labels', async () => {
    const a = newStore(), b = newStore()
    await importFiles([zipOf(nightFiles())], a)
    const [n] = await a.nights()
    await a.saveNight({ ...n, note: 'loud night' })
    await a.putLabels([label('l1', n.id), label('l2', n.id, 'cough')])
    const zip = await exportNights([n.id], a)
    const r = await importFiles([new File([zip], 'x.zip')], b)
    expect(r.nights).toEqual([n.id]); expect(r.labels).toBe(2)
    const [m] = await b.nights()
    expect(m).toMatchObject({ id: n.id, note: 'loud night', startMs: n.startMs, endMs: n.endMs }); expect(m.spans).toEqual(n.spans)
    expect(await (await b.readFile(n.id, 'seg_001.ogg')).arrayBuffer()).toEqual(await (await a.readFile(n.id, 'seg_001.ogg')).arrayBuffer())
    await b.deleteLabels(['l2'])
    await importFiles([new File([zip], 'x.zip')], b) // stale tombstone must not be undone by older data
    expect((await b.labels(n.id)).map((l) => l.id)).toEqual(['l1']); expect(await b.nights()).toHaveLength(1)
    await importFiles([zipOf(nightFiles())], b) // raw recorder zip again
    expect((await b.labels(n.id)).length).toBe(1); expect((await b.nights())[0].note).toBe('loud night')
  })
  it('several nights in one zip, and a folder import', async () => {
    const st = newStore()
    const r = await importFiles([zipOf({ ...nightFiles('2026-12-05_225151'), ...nightFiles('2026-12-06_231000') })], st)
    expect(r.nights.sort()).toEqual(['2026-12-05_225151', '2026-12-06_231000'])
    const st2 = newStore()
    const fs = Object.entries(nightFiles('snorelab_2026-12-05_225151')).map(([p, v]) => Object.assign(file(v as BlobPart, p.split('/')[1]), { webkitRelativePath: p }))
    expect((await importFiles(fs, st2)).nights).toEqual(['2026-12-05_225151'])
  })
  it('ignores zip entries that escape the folder', async () => {
    const st = newStore()
    const r = await importFiles([zipOf({ '../evil/seg_001.ogg': 'x', '/abs/levels.csv': 'x', 'a/../../b/seg_001.ogg': 'x', ...nightFiles() })], st)
    expect(r.skipped.length).toBeGreaterThanOrEqual(2); expect(r.nights).toEqual(['2026-12-05_225151'])
    expect((await st.rawNights()).map((n) => n.id)).toEqual(['2026-12-05_225151'])
  })
  it('backup and restore: models are lossless, settings and labels come back', async () => {
    const a = newStore(), b = newStore()
    const w = new Float32Array([0.1, -1e-30, 3.4028234663852886e38, 0.30000001192092896])
    const m: ModelBundle = {
      id: 'abc123', name: 'My head', createdAt: 5, updatedAt: 0, backbone: 'yamnet-1', preprocess: { targetRmsDb: -25, maxGainDb: 40 }, classes: ['snore', 'cough'],
      mean: new Float32Array([1, 2]), std: new Float32Array([3, 4]), weights: new Float32Array([...w, 5, 6, 7, 8].slice(0, 4)), bias: new Float32Array([9, 10]),
      thresholds: [0.5, 0.6], trainNights: ['n'], valNights: [], split: 'none', metrics: [],
    }
    await a.putModel(m)
    await a.saveSettings({ classes: [{ id: 'x', name: 'X', color: '#112233', key: 'q' }] })
    await importFiles([zipOf(nightFiles())], a)
    await a.putLabels([label('l1', '2026-12-05_225151')])
    const zip = await exportBackup({ nights: true }, a)
    const r = await restoreBackup(new File([zip], 'b.zip'), b)
    expect(r.models).toBe(1); expect(r.settings).toBe(true)
    const [m2] = await b.models()
    expect(Array.from(m2.weights)).toEqual(Array.from(m.weights)); expect(Array.from(m2.mean)).toEqual([1, 2]); expect(m2.classes).toEqual(['snore', 'cough'])
    expect((await b.settings()).classes[0].id).toBe('x'); expect(await b.labels()).toHaveLength(1); expect(await b.nights()).toHaveLength(1)
    const small = await exportBackup({ nights: false }, a)
    const c = newStore(); await restoreBackup(new File([small], 'c.zip'), c)
    expect(await c.nights()).toHaveLength(0); expect(await c.labels()).toHaveLength(1); expect(small.size).toBeLessThan(zip.size)
  })
  it('demo night is generated once, with spans, a gap and levels', async () => {
    const st = newStore()
    const id = await createDemoNight(st)
    expect(await createDemoNight(st)).toBe(id)
    const n = (await st.night(DEMO_ID))!
    expect(n.spans).toHaveLength(3); expect(n.spans.reduce((a, s) => a + s.samples, 0)).toBe(220 * 16000)
    expect(n.endMs - n.startMs).toBeGreaterThan(239000); expect((await st.levels(id)).length).toBeGreaterThanOrEqual(239)
  })
})

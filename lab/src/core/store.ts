import { DEFAULT_GATE } from '../dsp/gate'
import type { Analysis, Label, LabelClass, LevelRow, ModelBundle, Night, Settings } from '../types'
import { hasNative, listNative, nativeDelete, nativeFile } from './native'
import { parseLevels, parseNight } from './parse'
import { safeName } from './util'

/** Persistent data. IndexedDB for records, OPFS for files (IndexedDB blobs if OPFS is missing). */
export interface SyncChange { kind: 'night' | 'label' | 'model' | 'settings'; id: string }
export interface Store {
  nights(): Promise<Night[]> // newest first, without deleted ones; includes native nights
  night(id: string): Promise<Night | undefined>
  saveNight(n: Night): Promise<void>
  /** On this device only. Sync never spreads it. */
  deleteNight(id: string): Promise<void>
  readFile(nightId: string, name: string): Promise<Blob>
  levels(nightId: string): Promise<LevelRow[]>
  labels(nightId?: string): Promise<Label[]> // without deleted ones
  putLabels(labels: Label[]): Promise<void> // sets updatedAt
  deleteLabels(ids: string[]): Promise<void>
  models(): Promise<ModelBundle[]>
  putModel(m: ModelBundle): Promise<void>
  deleteModel(id: string): Promise<void>
  settings(): Promise<Settings>
  saveSettings(patch: Partial<Settings>): Promise<Settings>
  analysis(nightId: string): Promise<Analysis | undefined>
  putAnalysis(a: Analysis): Promise<void>
  /** Called after any change, from this tab or another. Returns the unsubscribe function. */
  subscribe(fn: (c: SyncChange) => void): () => void
}

export interface FileWriter { write(chunk: Uint8Array): Promise<void>; close(): Promise<void>; abort(): Promise<void> }
/** What import, export and sync need beyond the plain Store. Tombstones are included; updatedAt is kept as given. */
export interface StoreExt {
  rawNights(): Promise<Night[]>
  rawLabels(): Promise<Label[]>
  rawModels(): Promise<ModelBundle[]>
  /** Last-writer-wins merges. Return true if the record changed. */
  mergeNight(n: Night, force?: boolean): Promise<boolean>
  /** Removes stored files of a night (all, or one). Never touches native files. */
  dropFiles(nightId: string, name?: string): Promise<void>
  mergeLabels(ls: Label[]): Promise<number>
  mergeModel(m: ModelBundle): Promise<boolean>
  mergeSettings(s: Settings): Promise<boolean>
  writeFile(nightId: string, name: string, blob: Blob): Promise<void>
  openWriter(nightId: string, name: string): Promise<FileWriter>
  fileSize(nightId: string, name: string): Promise<number | undefined>
  analysisIds(): Promise<Set<string>>
  usage(): Promise<{ used: number; quota: number; persisted: boolean }>
  rawSettings(): Promise<Settings>
  close(): void
}
export type FullStore = Store & StoreExt

export const DEFAULT_CLASSES: LabelClass[] = [
  { id: 'breathing', name: 'Breathing', color: '#2f9bff', key: '1' },
  { id: 'snore', name: 'Snore', color: '#ff7a1a', key: '2' },
  { id: 'gasp', name: 'Gasp / snort', color: '#ff3d9a', key: '3' },
  { id: 'cough', name: 'Cough', color: '#ffd400', key: '4' },
  { id: 'speech', name: 'Speech', color: '#3ddc84', key: '5' },
  { id: 'movement', name: 'Movement', color: '#b06cff', key: '6' },
  { id: 'ambient', name: 'Ambient', color: '#19d3d3', key: '7' },
  { id: 'other', name: 'Other', color: '#9aa5b1', key: '8' },
  { id: 'apnea', name: 'Apnea (pause)', color: '#ff2d2d', key: '9' },
]
export const defaultSettings = (): Settings => ({
  classes: DEFAULT_CLASSES.map((c) => ({ ...c })), preprocess: { targetRmsDb: -25, maxGainDb: 40 }, gate: { ...DEFAULT_GATE },
  activeModelId: null, updatedAt: 0,
})

const req = <T,>(r: IDBRequest<T>) => new Promise<T>((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error) })
const done = (t: IDBTransaction) => new Promise<void>((ok, no) => { t.oncomplete = () => ok(); t.onerror = () => no(t.error); t.onabort = () => no(t.error) })
const STORES = ['nights', 'labels', 'models', 'kv', 'analysis', 'blobs']
const blobKey = (n: string, f: string) => n + '\u0000' + f
let lastTick = 0
const tick = () => (lastTick = Math.max(Date.now(), lastTick + 1))

export function createStore(dbName = 'snorelab'): FullStore {
  let dbp: Promise<IDBDatabase> | undefined
  const db = () => dbp ??= new Promise<IDBDatabase>((ok, no) => {
    const r = indexedDB.open(dbName, 1)
    r.onupgradeneeded = () => {
      for (const s of STORES) {
        const os = r.result.createObjectStore(s, s === 'kv' ? undefined : s === 'blobs' ? undefined : { keyPath: s === 'analysis' ? 'nightId' : 'id' })
        if (s === 'labels') os.createIndex('nightId', 'nightId')
      }
    }
    r.onsuccess = () => ok(r.result)
    r.onerror = () => no(r.error)
  })
  const get = async <T,>(s: string, k: IDBValidKey) => (await req((await db()).transaction(s).objectStore(s).get(k))) as T | undefined
  const all = async <T,>(s: string) => (await req((await db()).transaction(s).objectStore(s).getAll())) as T[]
  const put = async (s: string, v: unknown, k?: IDBValidKey) => { const t = (await db()).transaction(s, 'readwrite'); t.objectStore(s).put(v, k); await done(t) }

  let chan: BroadcastChannel | undefined
  const subs = new Set<(c: SyncChange) => void>()
  const channel = () => {
    if (!chan && typeof BroadcastChannel !== 'undefined') {
      chan = new BroadcastChannel('snorelab-' + dbName)
      chan.onmessage = (e) => subs.forEach((f) => f(e.data))
    }
    return chan
  }
  const emit = (c: SyncChange) => { subs.forEach((f) => f(c)); channel()?.postMessage(c) }

  let persisted = false
  const persist = () => { if (!persisted) { persisted = true; void navigator.storage?.persist?.().catch(() => {}) } }

  // ---- files: OPFS first, IndexedDB blobs as the fallback
  const opfsOk = typeof navigator !== 'undefined' && !!navigator.storage?.getDirectory && typeof FileSystemFileHandle !== 'undefined' && 'createWritable' in FileSystemFileHandle.prototype
  let opfsBroken = false
  const nightDir = async (id: string, create: boolean) => {
    const root = await navigator.storage.getDirectory()
    return (await root.getDirectoryHandle('snorelab-' + dbName, { create })).getDirectoryHandle(id, { create })
  }
  const check = (id: string, name: string) => { if (!safeName(id) || !safeName(name)) throw new Error('Invalid file name') }
  async function localFile(id: string, name: string): Promise<Blob | undefined> {
    check(id, name)
    if (opfsOk) {
      try { return await (await (await nightDir(id, false)).getFileHandle(name)).getFile() } catch { /* not in OPFS */ }
    }
    const b = await get<{ blob: Blob }>('blobs', blobKey(id, name))
    return b?.blob
  }
  async function dropLocal(id: string, name?: string) {
    if (opfsOk) {
      try {
        if (name) await (await nightDir(id, false)).removeEntry(name)
        else await (await navigator.storage.getDirectory().then((r) => r.getDirectoryHandle('snorelab-' + dbName))).removeEntry(id, { recursive: true })
      } catch { /* absent */ }
    }
    const d = await db(), t = d.transaction('blobs', 'readwrite')
    if (name) t.objectStore('blobs').delete(blobKey(id, name))
    else t.objectStore('blobs').delete(IDBKeyRange.bound(id + '\u0000', id + '\u0001'))
    await done(t)
  }
  async function openWriter(id: string, name: string): Promise<FileWriter> {
    check(id, name)
    persist()
    if (opfsOk && !opfsBroken) {
      try {
        const w = await (await (await nightDir(id, true)).getFileHandle(name, { create: true })).createWritable()
        return {
          write: (c) => w.write(c as unknown as BufferSource),
          close: async () => { await w.close(); const t = (await db()).transaction('blobs', 'readwrite'); t.objectStore('blobs').delete(blobKey(id, name)); await done(t) },
          abort: () => w.abort().catch(() => {}),
        }
      } catch { opfsBroken = true }
    }
    const parts: Uint8Array[] = []
    return {
      write: async (c) => { parts.push(c.slice()) },
      close: async () => { await put('blobs', { blob: new Blob(parts as BlobPart[]) }, blobKey(id, name)) },
      abort: async () => { parts.length = 0 },
    }
  }
  async function writeFile(id: string, name: string, blob: Blob) {
    const w = await openWriter(id, name)
    try {
      for (let o = 0; o < blob.size; o += 1 << 20) await w.write(new Uint8Array(await blob.slice(o, o + (1 << 20)).arrayBuffer()))
      if (!blob.size) await w.write(new Uint8Array(0))
      await w.close()
    } catch (e) { await w.abort(); throw e }
  }

  // ---- native nights: parsed once, then kept as ordinary records
  let nativeBusy: Promise<void> | undefined
  const syncNative = () => nativeBusy ??= (async () => {
    for (const n of await listNative()) {
      if (n.recording || !safeName(n.id)) continue
      const rec = await get<Night>('nights', n.id)
      const size = (x: { size: number }[]) => x.reduce((a, f) => a + f.size, 0)
      if (rec && (rec.origin !== 'native' || size(rec.files) === size(n.files))) continue
      const parsed = await parseNight(n.id, { files: n.files, blob: (f) => nativeFile(n.id, f) }, { origin: 'native' })
      await put('nights', rec ? { ...parsed, note: rec.note, updatedAt: rec.updatedAt, deleted: rec.deleted } : parsed)
      emit({ kind: 'night', id: n.id })
    }
  })().catch(() => {}).finally(() => { nativeBusy = undefined })

  const visibleNative = async (list: Night[]) => {
    if (!list.some((n) => n.origin === 'native')) return list
    const ids = hasNative() ? new Set((await listNative()).filter((n) => !n.recording).map((n) => n.id)) : new Set<string>()
    return list.filter((n) => n.origin !== 'native' || n.deleted || ids.has(n.id))
  }

  const s: FullStore = {
    async rawNights() { await syncNative(); return visibleNative(await all<Night>('nights')) },
    async nights() { return (await s.rawNights()).filter((n) => !n.deleted).sort((a, b) => b.startMs - a.startMs) },
    async night(id) { await syncNative(); const n = await get<Night>('nights', id); return n && !n.deleted ? n : undefined },
    async saveNight(n) { persist(); await put('nights', { ...n, updatedAt: tick() }); emit({ kind: 'night', id: n.id }) },
    async deleteNight(id) {
      const n = await get<Night>('nights', id)
      if (!n || n.deleted) return
      if (n.origin === 'native' && hasNative() && !nativeDelete(id)) return
      if (n.origin !== 'native') await dropLocal(id)
      const now = tick(), d = await db(), t = d.transaction(['nights', 'labels', 'analysis'], 'readwrite')
      t.objectStore('nights').put({ ...n, files: [], spans: [], note: '', deleted: true, updatedAt: now })
      t.objectStore('analysis').delete(id)
      const lbl = t.objectStore('labels')
      const rows = await req(lbl.index('nightId').getAll(id))
      // Gone, not tombstoned: clearing a night here must never delete its tags on another device.
      for (const l of rows) lbl.delete(l.id)
      await done(t)
      emit({ kind: 'night', id })
    },
    async readFile(nightId, name) {
      const n = await get<Night>('nights', nightId)
      if (n?.origin === 'native') return nativeFile(nightId, name)
      const b = await localFile(nightId, name)
      if (!b) throw new Error(`File not found: ${nightId}/${name}`)
      return b
    },
    async levels(nightId) {
      try { return parseLevels(await (await s.readFile(nightId, 'levels.csv')).text()) } catch { return [] }
    },
    async rawLabels() { return all<Label>('labels') },
    async labels(nightId) {
      const rows = nightId ? await req((await db()).transaction('labels').objectStore('labels').index('nightId').getAll(nightId)) : await s.rawLabels()
      return (rows as Label[]).filter((l) => !l.deleted).sort((a, b) => a.startMs - b.startMs)
    },
    async putLabels(ls) {
      const now = tick(), d = await db(), t = d.transaction('labels', 'readwrite')
      for (const l of ls) t.objectStore('labels').put({ ...l, updatedAt: now })
      await done(t)
      for (const l of ls) emit({ kind: 'label', id: l.id })
    },
    async deleteLabels(ids) {
      const now = tick(), d = await db(), t = d.transaction('labels', 'readwrite'), os = t.objectStore('labels')
      for (const id of ids) {
        const l = (await req(os.get(id))) as Label | undefined
        if (l) os.put({ ...l, deleted: true, updatedAt: now })
      }
      await done(t)
      for (const id of ids) emit({ kind: 'label', id })
    },
    async rawModels() { return all<ModelBundle>('models') },
    async models() { return (await s.rawModels()).filter((m) => !m.deleted).sort((a, b) => b.createdAt - a.createdAt) },
    async putModel(m) { await put('models', { ...m, updatedAt: tick() }); emit({ kind: 'model', id: m.id }) },
    async deleteModel(id) {
      const m = await get<ModelBundle>('models', id)
      if (!m || m.deleted) return
      const e = new Float32Array(0)
      await put('models', { ...m, mean: e, std: e, weights: e, bias: e, metrics: [], deleted: true, updatedAt: tick() })
      emit({ kind: 'model', id })
    },
    async rawSettings() { return { ...defaultSettings(), ...((await get<Settings>('kv', 'settings')) ?? {}) } },
    settings: () => s.rawSettings(),
    async saveSettings(patch) {
      const next = { ...(await s.rawSettings()), ...patch, updatedAt: tick() }
      await put('kv', next, 'settings')
      emit({ kind: 'settings', id: 'settings' })
      return next
    },
    analysis: (id) => get<Analysis>('analysis', id),
    async putAnalysis(a) { await put('analysis', a); emit({ kind: 'night', id: a.nightId }) },
    subscribe(fn) { subs.add(fn); channel(); return () => void subs.delete(fn) },

    async dropFiles(id, name) { if ((await get<Night>('nights', id))?.origin !== 'native') await dropLocal(id, name) },
    async mergeNight(n, force) {
      const cur = await get<Night>('nights', n.id)
      if (cur && !force && cur.updatedAt >= n.updatedAt) return false
      await put('nights', n); emit({ kind: 'night', id: n.id }); return true
    },
    async mergeLabels(ls) {
      const d = await db(), t = d.transaction('labels', 'readwrite'), os = t.objectStore('labels')
      const changed: string[] = []
      for (const l of ls) {
        const cur = (await req(os.get(l.id))) as Label | undefined
        if (!cur || cur.updatedAt < l.updatedAt) { os.put(l); changed.push(l.id) }
      }
      await done(t)
      changed.forEach((id) => emit({ kind: 'label', id }))
      return changed.length
    },
    async mergeModel(m) {
      const cur = await get<ModelBundle>('models', m.id)
      if (cur && cur.updatedAt >= m.updatedAt) return false
      await put('models', m); emit({ kind: 'model', id: m.id }); return true
    },
    async mergeSettings(x) {
      const cur = await get<Settings>('kv', 'settings')
      if (cur && cur.updatedAt >= x.updatedAt) return false
      await put('kv', x, 'settings'); emit({ kind: 'settings', id: 'settings' }); return true
    },
    writeFile, openWriter,
    async fileSize(id, name) { return (await localFile(id, name))?.size },
    async analysisIds() { return new Set(((await req((await db()).transaction('analysis').objectStore('analysis').getAllKeys())) as string[])) },
    async usage() {
      const e = (await navigator.storage?.estimate?.().catch(() => undefined)) ?? {}
      return { used: e.usage ?? 0, quota: e.quota ?? 0, persisted: (await navigator.storage?.persisted?.().catch(() => false)) ?? false }
    },
    close() { chan?.close(); chan = undefined; void dbp?.then((d) => d.close()); dbp = undefined },
  }
  return s
}

export const store: FullStore = createStore()

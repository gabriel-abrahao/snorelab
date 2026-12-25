import { Unzip, UnzipInflate } from 'fflate'
import { SAMPLE_RATE, type Label, type Night, type OnProgress } from '../types'
import { decodeBlob } from './audio'
import { levelsCsv, nightIdFromName, parseNight } from './parse'
import { store as defaultStore, type FullStore } from './store'
import { AUDIO_EXT, MAX_FILE_BYTES, SEG_RE, isNightFile, safePath, uid } from './util'
import { decodeModel, validLabel, validSettings } from './validate'

export interface ImportResult { nights: string[]; labels: number; models: number; settings: boolean; skipped: string[] }
export interface Entry { path: string; file: Blob }

/** Collects files (from a zip, a folder or loose audio), writes them to the store and builds the nights at the end. */
export class Importer {
  private groups = new Map<string, { sizes: Map<string, number>; labels: Label[]; note?: string }>()
  private loose = new Map<string, Night>()
  private modelParts = new Map<string, { json?: unknown; bin?: string }>()
  private settings: unknown
  private native?: Set<string>
  private res: ImportResult = { nights: [], labels: 0, models: 0, settings: false, skipped: [] }
  constructor(private st: FullStore = defaultStore, private fallbackId = '') {}

  private skip(path: string, why: string) { if (this.res.skipped.length < 50) this.res.skipped.push(`${path}: ${why}`) }
  private group(id: string) {
    let g = this.groups.get(id)
    if (!g) this.groups.set(id, (g = { sizes: new Map(), labels: [] }))
    return g
  }

  async add(path: string, blob: Blob, lastModified = 0): Promise<void> {
    const parts = safePath(path)
    if (!parts) return this.skip(path, 'unsafe path')
    const name = parts[parts.length - 1], dirs = parts.slice(0, -1)
    if (blob.size > MAX_FILE_BYTES) return this.skip(path, 'too large')
    if (dirs.length === 0 && name === 'settings.json') { try { this.settings = JSON.parse(await blob.text()) } catch { this.skip(path, 'bad JSON') } return }
    if (dirs.length === 0 && name === 'manifest.json') return
    if (dirs[0] === 'models' && dirs.length === 1 && /\.(json|bin)$/.test(name)) {
      const id = name.replace(/\.(json|bin)$/, '')
      const p = this.modelParts.get(id) ?? {}
      try { if (name.endsWith('.json')) p.json = JSON.parse(await blob.text()); else p.bin = await blob.text() } catch { this.skip(path, 'bad model file') }
      this.modelParts.set(id, p)
      return
    }
    if (AUDIO_EXT.test(name) && !SEG_RE.test(name)) return this.addLoose(name, blob, lastModified)
    const id = nightIdFromName(dirs[dirs.length - 1] ?? this.fallbackId)
    if (!id) return this.skip(path, 'no night folder name')
    if (name === 'labels.json') {
      try {
        const arr = JSON.parse(await blob.text())
        for (const l of Array.isArray(arr) ? arr : []) { const v = validLabel(l, id); if (v) this.group(id).labels.push(v) }
      } catch { this.skip(path, 'bad labels.json') }
      return
    }
    if (name === 'night.json') {
      try { const o = JSON.parse(await blob.text()); if (typeof o?.note === 'string') this.group(id).note = o.note.slice(0, 4000) } catch { /* ignore */ }
      return
    }
    if (!isNightFile(name)) return
    if (await this.isNative(id)) return this.skip(path, 'night is already on this phone')
    await this.st.writeFile(id, name, blob)
    this.group(id).sizes.set(name, blob.size)
  }

  private async isNative(id: string) {
    this.native ??= new Set((await this.st.rawNights()).filter((n) => n.origin === 'native').map((n) => n.id))
    return this.native.has(id)
  }

  private async addLoose(fileName: string, blob: Blob, lastModified: number) {
    let pcm: Float32Array
    try { pcm = await decodeBlob(blob) } catch { return this.skip(fileName, 'cannot decode this audio') }
    const stem = fileName.replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 40) || 'audio'
    const id = `import_${stem}_${blob.size.toString(36)}`
    const ext = /\.[A-Za-z0-9]+$/.exec(fileName)?.[0].toLowerCase() ?? '.audio'
    const name = `audio${ext}`
    const durMs = (pcm.length * 1000) / SAMPLE_RATE
    const startMs = Math.round((lastModified || Date.now()) - durMs)
    const csv = new Blob([levelsCsv(pcm, startMs)])
    await this.st.writeFile(id, name, blob)
    await this.st.writeFile(id, 'levels.csv', csv)
    this.loose.set(id, {
      id, startMs, endMs: Math.round(startMs + durMs), device: 'Imported audio', origin: 'stored', note: fileName.slice(0, 120), updatedAt: Date.now(),
      files: [{ name, size: blob.size }, { name: 'levels.csv', size: csv.size }],
      spans: [{ file: name, offsetSamples: 0, samples: pcm.length, startMs }],
    })
  }

  async finish(on?: OnProgress): Promise<ImportResult> {
    const existing = new Map((await this.st.rawNights()).map((n) => [n.id, n]))
    const total = this.groups.size + this.loose.size
    let i = 0
    const commit = async (n: Night) => {
      const old = existing.get(n.id)
      if (old && !old.deleted) {
        n.note = old.note || n.note
        if (JSON.stringify([old.files, old.spans, old.startMs, old.endMs, old.note]) === JSON.stringify([n.files, n.spans, n.startMs, n.endMs, n.note])) { this.res.nights.push(n.id); return }
      }
      n.updatedAt = Math.max(Date.now(), (old?.updatedAt ?? 0) + 1)
      await this.st.mergeNight(n)
      this.res.nights.push(n.id)
    }
    for (const [id, g] of this.groups) {
      on?.({ done: i++, total, note: id })
      if (g.sizes.size) {
        const files = [...g.sizes].map(([name, size]) => ({ name, size }))
        const n = await parseNight(id, { files, blob: (f) => this.st.readFile(id, f) })
        if (g.note) n.note = g.note
        await commit(n)
      }
      if (g.labels.length) this.res.labels += await this.st.mergeLabels(g.labels)
    }
    for (const n of this.loose.values()) { on?.({ done: i++, total, note: n.id }); await commit(n) }
    for (const p of this.modelParts.values()) {
      const m = p.bin !== undefined ? decodeModel(p.json, p.bin) : null
      if (m && (await this.st.mergeModel(m))) this.res.models++
    }
    const s = validSettings(this.settings)
    if (s && (await this.st.mergeSettings(s))) this.res.settings = true
    on?.({ done: total, total })
    return this.res
  }
}

/** Streams a zip: only one entry is held in memory at a time. */
export async function addZip(zip: Blob, imp: Importer, on?: OnProgress): Promise<void> {
  const unzip = new Unzip()
  unzip.register(UnzipInflate)
  let queue = Promise.resolve()
  let failure: unknown
  unzip.onfile = (f) => {
    if (f.name.endsWith('/')) return
    const chunks: Uint8Array[] = []
    let size = 0
    f.ondata = (err, data, final) => {
      if (err) { failure ??= err; return }
      size += data.length
      if (size > MAX_FILE_BYTES) { failure ??= new Error('A file in the zip is too large'); f.terminate(); return }
      chunks.push(data)
      if (final) { const b = new Blob(chunks as BlobPart[]); queue = queue.then(() => imp.add(f.name, b)).catch((e) => { failure ??= e }) }
    }
    f.start()
  }
  const reader = zip.stream().getReader()
  let read = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    unzip.push(value, false)
    read += value.length
    on?.({ done: read, total: zip.size, note: 'Reading zip' })
    await queue
    if (failure) throw failure
  }
  unzip.push(new Uint8Array(0), true)
  await queue
  if (failure) throw failure
}

export const isZip = (f: { name: string; type?: string }) => /\.zip$/i.test(f.name) || f.type === 'application/zip'

/** Folder picker (webkitdirectory) files, a plain list of files, or a mix of zips and audio. */
export async function importFiles(files: ArrayLike<File>, st: FullStore = defaultStore, on?: OnProgress): Promise<ImportResult> {
  const list = Array.from(files)
  const res: ImportResult = { nights: [], labels: 0, models: 0, settings: false, skipped: [] }
  const merge = (r: ImportResult) => { res.nights.push(...r.nights.filter((n) => !res.nights.includes(n))); res.labels += r.labels; res.models += r.models; res.settings ||= r.settings; res.skipped.push(...r.skipped) }
  const loose = list.filter((f) => !isZip(f))
  for (const z of list.filter(isZip)) {
    const imp = new Importer(st, nightIdFromName(z.name.replace(/\.zip$/i, '')) ?? 'import_' + uid().slice(0, 6))
    await addZip(z, imp, on)
    merge(await imp.finish(on))
  }
  if (loose.length) {
    const imp = new Importer(st)
    for (const f of loose) {
      const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name
      await imp.add(rel, f, f.lastModified)
    }
    merge(await imp.finish(on))
  }
  return res
}

// ---- drag and drop, and showDirectoryPicker
interface FsEntry { isFile: boolean; isDirectory: boolean; name: string; file?(ok: (f: File) => void, no: (e: unknown) => void): void; createReader?(): { readEntries(ok: (e: FsEntry[]) => void, no: (e: unknown) => void): void } }
async function walkEntry(e: FsEntry, prefix: string, out: File[]): Promise<void> {
  if (e.isFile) {
    const f = await new Promise<File>((ok, no) => e.file!(ok, no))
    Object.defineProperty(f, 'webkitRelativePath', { value: prefix + e.name })
    out.push(f)
  } else if (e.isDirectory) {
    const r = e.createReader!()
    for (;;) {
      const batch = await new Promise<FsEntry[]>((ok, no) => r.readEntries(ok, no))
      if (!batch.length) break
      for (const c of batch) await walkEntry(c, prefix + e.name + '/', out)
    }
  }
}
/** Call synchronously from the drop handler (the DataTransfer is empty after the first await). */
export function filesFromDrop(dt: DataTransfer): Promise<File[]> {
  const entries = Array.from(dt.items ?? []).map((i) => (i as DataTransferItem & { webkitGetAsEntry?(): FsEntry | null }).webkitGetAsEntry?.() ?? null)
  const plain = Array.from(dt.files ?? [])
  return (async () => {
    if (!entries.length || entries.some((e) => !e)) return plain
    const out: File[] = []
    for (const e of entries) await walkEntry(e!, '', out)
    return out
  })()
}
export async function filesFromDirectoryHandle(dir: FileSystemDirectoryHandle, prefix = ''): Promise<File[]> {
  const out: File[] = []
  const it = (dir as unknown as { values(): AsyncIterable<FileSystemHandle> }).values()
  for await (const h of it) {
    if (h.kind === 'file') {
      const f = await (h as FileSystemFileHandle).getFile()
      Object.defineProperty(f, 'webkitRelativePath', { value: prefix + dir.name + '/' + f.name })
      out.push(f)
    } else out.push(...(await filesFromDirectoryHandle(h as FileSystemDirectoryHandle, prefix + dir.name + '/')))
  }
  return out
}
export const canPickDirectory = () => typeof (globalThis as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function'
export async function pickDirectory(): Promise<File[]> {
  const dir = await (globalThis as unknown as { showDirectoryPicker(): Promise<FileSystemDirectoryHandle> }).showDirectoryPicker()
  return filesFromDirectoryHandle(dir)
}

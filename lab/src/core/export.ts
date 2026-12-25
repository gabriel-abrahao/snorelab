import { Zip, ZipDeflate, ZipPassThrough } from 'fflate'
import type { OnProgress } from '../types'
import { importFiles, type ImportResult } from './import'
import { store as defaultStore, type FullStore } from './store'
import { encodeModel } from './validate'

class ZipBuilder {
  private chunks: Uint8Array[] = []
  private failure: unknown
  private zip = new Zip((err, chunk) => { if (err) this.failure = err; else this.chunks.push(chunk) })
  async addBlob(name: string, blob: Blob): Promise<void> {
    const f = /\.(ogg|opus|m4a|mp3|aac|flac)$/i.test(name) ? new ZipPassThrough(name) : new ZipDeflate(name, { level: 3 })
    this.zip.add(f)
    const r = blob.stream().getReader()
    for (;;) {
      const { done, value } = await r.read()
      if (done) break
      f.push(value, false)
      if (this.failure) throw this.failure
    }
    f.push(new Uint8Array(0), true)
  }
  addText(name: string, text: string) { return this.addBlob(name, new Blob([text])) }
  async finish(): Promise<Blob> {
    this.zip.end()
    if (this.failure) throw this.failure
    return new Blob(this.chunks as BlobPart[], { type: 'application/zip' })
  }
}

async function addNight(z: ZipBuilder, st: FullStore, id: string, prefix: string, withFiles: boolean, on?: () => void) {
  const n = (await st.rawNights()).find((x) => x.id === id)
  if (!n || n.deleted) return
  if (withFiles) for (const f of n.files) { await z.addBlob(`${prefix}${id}/${f.name}`, await st.readFile(id, f.name)); on?.() }
  await z.addText(`${prefix}${id}/night.json`, JSON.stringify({ id, note: n.note, device: n.device, startMs: n.startMs, endMs: n.endMs }))
  await z.addText(`${prefix}${id}/labels.json`, JSON.stringify(await st.labels(id)))
}

/** Night folders in the recorder's format (plus night.json and labels.json) as one zip. */
export async function exportNights(ids: string[], st: FullStore = defaultStore, on?: OnProgress): Promise<Blob> {
  const z = new ZipBuilder()
  let i = 0
  for (const id of ids) { on?.({ done: i++, total: ids.length, note: id }); await addNight(z, st, id, '', true) }
  on?.({ done: ids.length, total: ids.length })
  return z.finish()
}

/** Everything but the analysis cache: settings, labels, models and (optionally) the nights. */
export async function exportBackup(opts: { nights: boolean }, st: FullStore = defaultStore, on?: OnProgress): Promise<Blob> {
  const z = new ZipBuilder()
  await z.addText('manifest.json', JSON.stringify({ format: 'snorelab-backup', version: 1, created: Date.now(), nights: opts.nights }))
  const settings = await st.rawSettings()
  if (settings.updatedAt) await z.addText('settings.json', JSON.stringify(settings))
  for (const m of await st.models()) {
    const { meta, data } = encodeModel(m)
    await z.addText(`models/${m.id}.json`, JSON.stringify(meta))
    await z.addText(`models/${m.id}.bin`, data)
  }
  const nights = (await st.nights()).map((n) => n.id)
  let i = 0
  for (const id of nights) { on?.({ done: i++, total: nights.length, note: id }); await addNight(z, st, id, 'nights/', opts.nights) }
  on?.({ done: nights.length, total: nights.length })
  return z.finish()
}

/** Backups and exports are ordinary zips, so restoring is importing. Records merge by newest updatedAt. */
export function restoreBackup(file: File, st: FullStore = defaultStore, on?: OnProgress): Promise<ImportResult> {
  return importFiles([file], st, on)
}

import { importFiles } from '../core/import'
import { replaceHash } from './router'
import { toast, trackProgress } from './kit'

export const SHARED_CACHE = 'snorelab-shared'

/** Imports zips that the service worker stashed from the Android share sheet, then clears the stash. */
export async function consumeSharedFiles(): Promise<number> {
  if (!('caches' in window)) return 0
  const cache = await caches.open(SHARED_CACHE)
  const reqs = await cache.keys()
  const files: File[] = []
  for (const r of reqs) {
    const res = await cache.match(r)
    if (!res) continue
    const name = decodeURIComponent(res.headers.get('x-file-name') ?? 'shared.zip')
    files.push(new File([await res.blob()], name, { type: res.headers.get('content-type') ?? 'application/zip' }))
  }
  replaceHash('#/library')
  if (!files.length) return 0
  const t = trackProgress('Importing shared file')
  try {
    const r = await importFiles(files, undefined, t.on)
    for (const q of reqs) await cache.delete(q)
    t.done(r.nights.length ? `Imported ${r.nights.length} night${r.nights.length === 1 ? '' : 's'}` : 'Nothing to import in the shared file')
    if (r.skipped.length) toast(`${r.skipped.length} files skipped`)
  } catch (e) { t.fail(e) }
  return files.length
}

import { SAMPLE_RATE, type Night } from '../types'
import { store } from './store'

const MAX_CACHE = 4
const cache = new Map<string, Float32Array>()
const pending = new Map<string, Promise<Float32Array>>()

/** Decode any browser-supported audio blob to 16 kHz mono. */
export async function decodeBlob(blob: Blob): Promise<Float32Array> {
  const ctx = new OfflineAudioContext(1, 1, SAMPLE_RATE)
  const buf = await ctx.decodeAudioData(await blob.arrayBuffer())
  if (buf.numberOfChannels === 1) return buf.getChannelData(0).slice()
  const out = new Float32Array(buf.length)
  const n = buf.numberOfChannels
  for (let c = 0; c < n; c++) {
    const d = buf.getChannelData(c)
    for (let i = 0; i < out.length; i++) out[i] += d[i] / n
  }
  return out
}

/** Decode one file to 16 kHz mono. Keeps a small LRU cache and shares concurrent decodes. */
export function decodeFile(night: Night, file: string): Promise<Float32Array> {
  const key = night.id + '/' + file
  const hit = cache.get(key)
  if (hit) { cache.delete(key); cache.set(key, hit); return Promise.resolve(hit) }
  let p = pending.get(key)
  if (!p) {
    p = store.readFile(night.id, file).then(decodeBlob).then((pcm) => {
      cache.set(key, pcm)
      while (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value as string)
      return pcm
    }).finally(() => pending.delete(key))
    pending.set(key, p)
  }
  return p
}
export function dropAudioCache(nightId?: string): void {
  for (const k of [...cache.keys()]) if (!nightId || k.startsWith(nightId + '/')) cache.delete(k)
}

/** PCM between two wall times; gaps between spans are filled with zeros. */
export async function readPcm(night: Night, startMs: number, endMs: number): Promise<Float32Array> {
  const out = new Float32Array(Math.max(0, Math.round(((endMs - startMs) * SAMPLE_RATE) / 1000)))
  for (const sp of night.spans) {
    const spEnd = sp.startMs + (sp.samples * 1000) / SAMPLE_RATE
    if (spEnd <= startMs || sp.startMs >= endMs) continue
    const pcm = await decodeFile(night, sp.file)
    const from = Math.max(startMs, sp.startMs), to = Math.min(endMs, spEnd)
    const src = sp.offsetSamples + Math.round(((from - sp.startMs) * SAMPLE_RATE) / 1000)
    const dst = Math.round(((from - startMs) * SAMPLE_RATE) / 1000)
    const n = Math.min(Math.round(((to - from) * SAMPLE_RATE) / 1000), pcm.length - src, out.length - dst)
    if (n > 0 && src >= 0) out.set(pcm.subarray(src, src + n), dst)
  }
  return out
}

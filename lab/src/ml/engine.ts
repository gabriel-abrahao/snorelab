import { decodeFile } from '../core/audio'
import { store } from '../core/store'
import { WINDOW_SAMPLES } from '../types'
import type { Analysis, Label, ModelBundle, Night, OnProgress, Preprocess } from '../types'
import { InferencePool, type PoolInfo } from './pool'
import { chooseHop, windowsIn } from './windows'
import type { TrainJob, TrainOut } from './train'

export { applyModel } from './head'
export { suggestLabels } from './suggest'

export { YAMNET_KEEP } from './keep'
import { YAMNET_KEEP } from './keep'
export type { TrainOptions } from './train'
import type { TrainOptions } from './train'

export interface AnalyseOptions { backend?: 'auto' | 'webgpu' | 'wasm'; workers?: number; onInfo?: (i: PoolInfo) => void }

export const modelUrl = () => new URL('models/yamnet.onnx', document.baseURI).href

/** Runs YAMNet over a night in workers and stores the result. */
export async function analyseNight(n: Night, p: Preprocess, on?: OnProgress, signal?: AbortSignal, opts: AnalyseOptions = {}): Promise<Analysis> {
  const a = await analyseSpans(n, p, on, signal, opts)
  await store.putAnalysis(a)
  return a
}

/** Same as analyseNight without storing. Exported for tests and tools. */
export async function analyseSpans(n: Night, p: Preprocess, on?: OnProgress, signal?: AbortSignal, opts: AnalyseOptions = {}): Promise<Analysis> {
  const aborted = () => new DOMException('Analysis cancelled', 'AbortError')
  if (signal?.aborted) throw aborted()
  const hop = chooseHop(n.spans)
  const cap = n.spans.reduce((s, sp) => s + windowsIn(sp.samples, hop), 0)
  const K = YAMNET_KEEP.length
  const startMs = new Float64Array(cap), rmsDb = new Float32Array(cap), scores = new Float32Array(cap * K), embeddings = new Float32Array(cap * 1024)
  if (!cap) return { nightId: n.id, preprocess: p, startMs: startMs, rmsDb, scores, embeddings }

  on?.({ done: 0, total: cap, note: 'Loading the model' })
  const pool = new InferencePool()
  const onAbort = () => pool.close()
  signal?.addEventListener('abort', onAbort)
  try {
    const info = await pool.start(modelUrl(), YAMNET_KEEP.map(k => k.index), opts.backend ?? 'auto', opts.workers)
    opts.onInfo?.(info)
    const batch = info.backend === 'webgpu' ? 32 : 8
    const inflight = new Set<Promise<void>>()
    let pos = 0, done = 0
    const submit = (from: number, count: number, buf: Float32Array) => {
      const job = pool.run(count, buf, p).then(r => {
        rmsDb.set(r.rmsDb, from); scores.set(r.scores, from * K); embeddings.set(r.emb, from * 1024)
        done += count
        on?.({ done, total: cap, note: `${info.backend}, ${info.workers} worker${info.workers > 1 ? 's' : ''}` })
      })
      const tracked = job.finally(() => inflight.delete(tracked))
      inflight.add(tracked)
      return tracked
    }
    const files = new Map<string, Float32Array>()
    for (const sp of n.spans) {
      if (signal?.aborted) throw aborted()
      let pcm = files.get(sp.file)
      if (!pcm) { files.clear(); pcm = await decodeFile(n, sp.file); files.set(sp.file, pcm) }
      const count = windowsIn(Math.min(sp.samples, pcm.length - sp.offsetSamples), hop)
      for (let k = 0; k < count;) {
        const m = Math.min(batch, count - k)
        const buf = new Float32Array(m * WINDOW_SAMPLES)
        for (let j = 0; j < m; j++) {
          const s = sp.offsetSamples + (k + j) * hop
          buf.set(pcm.subarray(s, s + WINDOW_SAMPLES), j * WINDOW_SAMPLES)
          startMs[pos + j] = sp.startMs + ((k + j) * hop) / 16
        }
        while (inflight.size >= pool.size * 2) await Promise.race(inflight)
        if (signal?.aborted) throw aborted()
        submit(pos, m, buf)
        pos += m; k += m
      }
    }
    await Promise.all(inflight)
    if (signal?.aborted) throw aborted()
    return { nightId: n.id, preprocess: p, startMs: startMs.slice(0, pos), rmsDb: rmsDb.slice(0, pos), scores: scores.slice(0, pos * K), embeddings: embeddings.slice(0, pos * 1024) }
  } catch (e) {
    if (signal?.aborted) throw aborted()
    throw e
  } finally {
    signal?.removeEventListener('abort', onAbort)
    pool.close()
  }
}

/** Trains in a worker, from the stored analyses and the user labels of the given nights. */
export async function trainModel(nights: Night[], labels: Label[], o: TrainOptions, on?: OnProgress, signal?: AbortSignal): Promise<ModelBundle> {
  const analyses: Analysis[] = []
  for (const n of nights) {
    on?.({ done: analyses.length, total: nights.length, note: 'Loading analyses' })
    const a = await store.analysis(n.id)
    if (a) analyses.push(a)
  }
  if (!analyses.length) throw new Error('None of the selected nights has been analysed yet. Analyse them first (Screening view).')
  const w = new Worker(new URL('./train.worker.ts', import.meta.url), { type: 'module' })
  try {
    return await new Promise<ModelBundle>((ok, fail) => {
      signal?.addEventListener('abort', () => fail(new DOMException('Training cancelled', 'AbortError')))
      w.onerror = e => fail(new Error(e.message || 'Training worker failed'))
      w.onmessage = (e: MessageEvent<TrainOut>) => {
        if (e.data.type === 'progress') on?.(e.data.progress)
        else if (e.data.type === 'error') fail(new Error(e.data.message))
        else ok(e.data.model)
      }
      const job: TrainJob = { analyses, labels, options: o }
      w.postMessage(job)
    })
  } finally { w.terminate() }
}

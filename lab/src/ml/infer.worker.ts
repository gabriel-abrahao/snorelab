/// <reference lib="webworker" />
import * as ort from 'onnxruntime-web'
import wasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.jsep.wasm?url'
import { WINDOW_SAMPLES } from '../types'
import { applyGain } from './windows'
import type { Preprocess } from '../types'

export type InMsg =
  | { type: 'init'; modelUrl: string; backend: 'auto' | 'webgpu' | 'wasm'; keep: number[] }
  | { type: 'run'; id: number; n: number; data: Float32Array; pre: Preprocess }
export type OutMsg =
  | { type: 'ready'; backend: 'webgpu' | 'wasm'; note?: string }
  | { type: 'result'; id: number; n: number; rmsDb: Float32Array; scores: Float32Array; emb: Float32Array }
  | { type: 'error'; id?: number; message: string }

ort.env.wasm.wasmPaths = { wasm: wasmUrl } as never
ort.env.wasm.numThreads = 1
ort.env.wasm.proxy = false

let session: ort.InferenceSession
let keep: number[] = []

const make = (bytes: Uint8Array, ep: 'webgpu' | 'wasm') =>
  ort.InferenceSession.create(bytes, { executionProviders: [ep], graphOptimizationLevel: 'all' })

async function infer(s: ort.InferenceSession, data: Float32Array, n: number) {
  const out = await s.run({ waveform: new ort.Tensor('float32', data, [n, WINDOW_SAMPLES]) })
  return { scores: out.scores.data as Float32Array, emb: out.embeddings.data as Float32Array }
}

/** Deterministic test windows: noise bursts and tones at different levels. */
function probeWindows(n = 4): Float32Array {
  const d = new Float32Array(n * WINDOW_SAMPLES)
  let x = 12345
  for (let w = 0; w < n; w++) for (let i = 0; i < WINDOW_SAMPLES; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    const noise = x / 2 ** 32 - 0.5
    d[w * WINDOW_SAMPLES + i] = 0.2 * noise * (1 + w) / n + 0.1 * Math.sin(i * 0.05 * (w + 1)) * (w % 2)
  }
  return d
}

async function init(m: Extract<InMsg, { type: 'init' }>): Promise<OutMsg> {
  keep = m.keep
  const bytes = new Uint8Array(await (await fetch(m.modelUrl)).arrayBuffer())
  let note: string | undefined
  if (m.backend !== 'wasm' && (self as unknown as { navigator: { gpu?: unknown } }).navigator.gpu) {
    try {
      const gpu = await make(bytes, 'webgpu')
      const ref = await make(bytes, 'wasm')
      const p = probeWindows()
      const [a, b] = [await infer(gpu, p, 4), await infer(ref, p, 4)]
      const dS = maxDiff(a.scores, b.scores)
      const dE = maxDiff(a.emb, b.emb) / (maxAbs(b.emb) + 1e-6)
      await ref.release()
      if (dS < 0.02 && dE < 0.02) { session = gpu; return { type: 'ready', backend: 'webgpu', note: `check ok (score diff ${dS.toExponential(1)})` } }
      await gpu.release()
      note = `WebGPU output differs from the reference (score diff ${dS.toFixed(3)}), using wasm`
    } catch (e) { console.info("WebGPU unavailable", e); note = "No usable graphics acceleration, so this ran on the processor" }
  } else if (m.backend !== 'wasm') note = 'No graphics acceleration in this browser, so this ran on the processor'
  session = await make(bytes, 'wasm')
  return { type: 'ready', backend: 'wasm', note }
}

const maxDiff = (a: Float32Array, b: Float32Array) => { let m = 0; for (let i = 0; i < a.length; i++) { const d = Math.abs(a[i] - b[i]); if (!(d <= m)) m = d } return m }
const maxAbs = (a: Float32Array) => { let m = 0; for (const v of a) m = Math.max(m, Math.abs(v)); return m }

self.onmessage = async (ev: MessageEvent<InMsg>) => {
  const m = ev.data
  const post = (o: OutMsg, tr: Transferable[] = []) => (self as unknown as Worker).postMessage(o, tr)
  try {
    if (m.type === 'init') { post(await init(m)); return }
    const rmsDb = new Float32Array(m.n)
    for (let i = 0; i < m.n; i++) rmsDb[i] = applyGain(m.data.subarray(i * WINDOW_SAMPLES, (i + 1) * WINDOW_SAMPLES), m.pre).rmsDb
    const { scores, emb } = await infer(session, m.data, m.n)
    const k = new Float32Array(m.n * keep.length)
    for (let i = 0; i < m.n; i++) keep.forEach((c, j) => { k[i * keep.length + j] = scores[i * 521 + c] })
    const e = emb.slice()
    post({ type: 'result', id: m.id, n: m.n, rmsDb, scores: k, emb: e }, [rmsDb.buffer, k.buffer, e.buffer])
  } catch (e) { post({ type: 'error', id: m.type === 'run' ? m.id : undefined, message: (e as Error).message ?? String(e) }) }
}

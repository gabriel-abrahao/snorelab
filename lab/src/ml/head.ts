import type { Analysis, Metrics, ModelBundle, Preprocess } from '../types'

export const DIM = 1024

export const sigmoid = (x: number) => 1 / (1 + Math.exp(-x))

/** [n, classes] probabilities. Uses the model's own standardisation. */
export function applyModel(m: ModelBundle, a: Analysis): Float32Array {
  const n = a.startMs.length, C = m.classes.length
  const out = new Float32Array(n * C), z = new Float32Array(DIM)
  for (let i = 0; i < n; i++) {
    const row = a.embeddings.subarray(i * DIM, (i + 1) * DIM)
    for (let d = 0; d < DIM; d++) z[d] = (row[d] - m.mean[d]) / m.std[d]
    for (let c = 0; c < C; c++) {
      let s = m.bias[c]
      const w = m.weights.subarray(c * DIM, (c + 1) * DIM)
      for (let d = 0; d < DIM; d++) s += w[d] * z[d]
      out[i * C + c] = sigmoid(s)
    }
  }
  return out
}

// ---- hashing (crypto.subtle only exists in secure contexts, so keep a small fallback) ----
const K = Uint32Array.from('428a2f98 71374491 b5c0fbcf e9b5dba5 3956c25b 59f111f1 923f82a4 ab1c5ed5 d807aa98 12835b01 243185be 550c7dc3 72be5d74 80deb1fe 9bdc06a7 c19bf174 e49b69c1 efbe4786 0fc19dc6 240ca1cc 2de92c6f 4a7484aa 5cb0a9dc 76f988da 983e5152 a831c66d b00327c8 bf597fc7 c6e00bf3 d5a79147 06ca6351 14292967 27b70a85 2e1b2138 4d2c6dfc 53380d13 650a7354 766a0abb 81c2c92e 92722c85 a2bfe8a1 a81a664b c24b8b70 c76c51a3 d192e819 d6990624 f40e3585 106aa070 19a4c116 1e376c08 2748774c 34b0bcb5 391c0cb3 4ed8aa4a 5b9cca4f 682e6ff3 748f82ee 78a5636f 84c87814 8cc70208 90befffa a4506ceb bef9a3f7 c67178f2'.split(' ').map(h => parseInt(h, 16)))
function sha256Js(data: Uint8Array): string {
  const H = Uint32Array.of(0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19)
  const len = data.length, total = (len + 9 + 63) & ~63
  const buf = new Uint8Array(total); buf.set(data); buf[len] = 0x80
  const dv = new DataView(buf.buffer)
  dv.setUint32(total - 8, Math.floor(len / 0x20000000)); dv.setUint32(total - 4, (len << 3) >>> 0)
  const w = new Uint32Array(64), r = (x: number, n: number) => (x >>> n) | (x << (32 - n))
  for (let o = 0; o < total; o += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(o + i * 4)
    for (let i = 16; i < 64; i++) {
      const s0 = r(w[i - 15], 7) ^ r(w[i - 15], 18) ^ (w[i - 15] >>> 3), s1 = r(w[i - 2], 17) ^ r(w[i - 2], 19) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0
    }
    let [a, b, c, d, e, f, g, h] = H
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (r(e, 6) ^ r(e, 11) ^ r(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0
      const t2 = ((r(a, 2) ^ r(a, 13) ^ r(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0
    }
    H[0] += a; H[1] += b; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h
  }
  return [...H].map(x => x.toString(16).padStart(8, '0')).join('')
}
export async function sha256Hex(data: Uint8Array): Promise<string> {
  if (globalThis.crypto?.subtle) {
    const d = await crypto.subtle.digest('SHA-256', data as BufferSource)
    return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('')
  }
  return sha256Js(data)
}

const f32bytes = (a: Float32Array) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength)
/** Content hash of everything that changes predictions. Names, dates and metrics are not part of it. */
export async function bundleId(m: Pick<ModelBundle, 'backbone' | 'preprocess' | 'classes' | 'mean' | 'std' | 'weights' | 'bias' | 'thresholds'>): Promise<string> {
  const head = new TextEncoder().encode(JSON.stringify([m.backbone, m.preprocess, m.classes, m.thresholds.map(t => Math.fround(t))]))
  const parts = [head, f32bytes(m.mean), f32bytes(m.std), f32bytes(m.weights), f32bytes(m.bias)]
  const all = new Uint8Array(parts.reduce((s, p) => s + p.length, 0))
  let o = 0
  for (const p of parts) { all.set(p, o); o += p.length }
  return sha256Hex(all)
}

// ---- one-file JSON bundle: plain text, base64 float32 arrays, no ONNX needed to read it ----
const FORMAT = 'snorelab-model'
export function toBase64(a: Float32Array): string {
  let s = ''
  const b = f32bytes(a)
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000))
  return btoa(s)
}
export function fromBase64(s: string, length: number, what: string): Float32Array {
  let bin: string
  try { bin = atob(s) } catch { throw new Error(`Model file: "${what}" is not valid base64`) }
  if (bin.length !== length * 4) throw new Error(`Model file: "${what}" has ${bin.length / 4} numbers, expected ${length}`)
  const out = new Float32Array(length)
  new Uint8Array(out.buffer).set(Uint8Array.from(bin, c => c.charCodeAt(0)))
  if (out.some(v => !Number.isFinite(v))) throw new Error(`Model file: "${what}" contains invalid numbers`)
  return out
}

export function exportBundle(m: ModelBundle): string {
  const { mean, std, weights, bias, ...rest } = m
  return JSON.stringify({
    format: FORMAT, version: 1, ...rest, dim: DIM,
    mean: toBase64(mean), std: toBase64(std), weights: toBase64(weights), bias: toBase64(bias),
  })
}

const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x)
const isPre = (p: unknown): p is Preprocess => !!p && typeof p === 'object' && (((p as Preprocess).targetRmsDb === null) || isNum((p as Preprocess).targetRmsDb)) && isNum((p as Preprocess).maxGainDb)

/** Parses and validates a model file. The result is stored under its content hash. Throws readable errors. */
export async function importBundle(text: string): Promise<ModelBundle> {
  let j: Record<string, unknown>
  try { j = JSON.parse(text) } catch { throw new Error('This is not an openSnorelab model file (not valid JSON)') }
  if (!j || j.format !== FORMAT) throw new Error('This is not an openSnorelab model file')
  if (j.version !== 1) throw new Error(`Model file version ${String(j.version)} is not supported`)
  if (j.backbone !== 'yamnet-1') throw new Error(`Unknown backbone "${String(j.backbone)}"`)
  if (j.dim !== DIM) throw new Error('Model file has a different embedding size')
  const classes = j.classes
  if (!Array.isArray(classes) || !classes.length || classes.some(c => typeof c !== 'string' || !c) || new Set(classes).size !== classes.length) throw new Error('Model file has an invalid class list')
  const C = classes.length
  if (!isPre(j.preprocess)) throw new Error('Model file has invalid gain settings')
  if (!Array.isArray(j.thresholds) || j.thresholds.length !== C || j.thresholds.some(t => !isNum(t) || t <= 0 || t >= 1)) throw new Error('Model file has invalid thresholds')
  const mean = fromBase64(String(j.mean), DIM, 'mean'), std = fromBase64(String(j.std), DIM, 'std')
  if (std.some(v => v <= 0)) throw new Error('Model file has a non-positive standard deviation')
  const weights = fromBase64(String(j.weights), C * DIM, 'weights'), bias = fromBase64(String(j.bias), C, 'bias')
  const strs = (x: unknown) => Array.isArray(x) && x.every(s => typeof s === 'string') ? x as string[] : []
  const metrics = (Array.isArray(j.metrics) ? j.metrics : []).filter((m): m is Metrics => !!m && typeof (m as Metrics).cls === 'string')
  const m: ModelBundle = {
    id: '', name: typeof j.name === 'string' && j.name ? j.name : 'Imported model',
    createdAt: isNum(j.createdAt) ? j.createdAt : Date.now(), updatedAt: Date.now(),
    backbone: 'yamnet-1', preprocess: j.preprocess, classes: classes as string[], mean, std, weights, bias,
    thresholds: j.thresholds as number[], trainNights: strs(j.trainNights), valNights: strs(j.valNights),
    split: j.split === 'by-night' || j.split === 'by-time' ? j.split : 'none', metrics,
  }
  m.id = await bundleId(m)
  if (typeof j.id === 'string' && j.id && j.id !== m.id) throw new Error('The model file does not match its checksum. It was edited or damaged.')
  return m
}

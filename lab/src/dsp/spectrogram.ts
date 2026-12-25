import { SAMPLE_RATE } from '../types'

export type FreqScale = 'linear' | 'mel' | 'log'
export interface SpecParams {
  fft: number // 256..2048, power of two
  hop: number // samples per column
  scale: FreqScale
  fMin: number
  fMax: number
  rows: number
}
/** Spectrogram values are stored as bytes: dB = q * Q_STEP + Q_MIN. 0 dB is a full-scale sine. */
export const Q_MIN = -120
export const Q_STEP = 0.5
export const qToDb = (q: number) => q * Q_STEP + Q_MIN
export const dbToQ = (db: number) => Math.min(255, Math.max(0, Math.round((db - Q_MIN) / Q_STEP)))
export const NYQUIST = SAMPLE_RATE / 2

const fftCache = new Map<number, { cos: Float64Array; sin: Float64Array; rev: Uint32Array; win: Float64Array; norm: number }>()
function plan(n: number) {
  let p = fftCache.get(n)
  if (p) return p
  const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2), rev = new Uint32Array(n), win = new Float64Array(n)
  for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos((2 * Math.PI * i) / n); sin[i] = -Math.sin((2 * Math.PI * i) / n) }
  const bits = Math.log2(n)
  for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b); rev[i] = r }
  let sum = 0
  for (let i = 0; i < n; i++) { win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n); sum += win[i] }
  p = { cos, sin, rev, win, norm: 2 / sum }
  fftCache.set(n, p)
  return p
}
/** In-place complex FFT, length a power of two. */
export function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length, { cos, sin, rev } = plan(n)
  for (let i = 0; i < n; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t } }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1, step = n / size
    for (let i = 0; i < n; i += size) {
      for (let j = 0, k = 0; j < half; j++, k += step) {
        const a = i + j, b = a + half
        const tr = re[b] * cos[k] - im[b] * sin[k], ti = re[b] * sin[k] + im[b] * cos[k]
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti
      }
    }
  }
}

export const hzToMel = (f: number) => 2595 * Math.log10(1 + f / 700)
export const melToHz = (m: number) => 700 * (Math.pow(10, m / 2595) - 1)
const LOG_MIN = 20
/** Scale coordinate of a frequency, and the inverse. */
export function toScale(f: number, s: FreqScale): number { return s === 'mel' ? hzToMel(f) : s === 'log' ? Math.log2(Math.max(f, LOG_MIN)) : f }
export function fromScale(v: number, s: FreqScale): number { return s === 'mel' ? melToHz(v) : s === 'log' ? Math.pow(2, v) : v }
export function clampRange(fMin: number, fMax: number, s: FreqScale): [number, number] {
  const lo = Math.max(s === 'log' ? LOG_MIN : 0, Math.min(fMin, NYQUIST - 100))
  return [lo, Math.min(NYQUIST, Math.max(fMax, lo + 100))]
}
/** Frequency at a fractional position (0 = bottom, 1 = top) of a display with these limits. */
export function freqAt(frac: number, p: Pick<SpecParams, 'scale' | 'fMin' | 'fMax'>): number {
  const [lo, hi] = clampRange(p.fMin, p.fMax, p.scale)
  const a = toScale(lo, p.scale), b = toScale(hi, p.scale)
  return fromScale(a + (b - a) * frac, p.scale)
}
export function fracOfFreq(f: number, p: Pick<SpecParams, 'scale' | 'fMin' | 'fMax'>): number {
  const [lo, hi] = clampRange(p.fMin, p.fMax, p.scale)
  const a = toScale(lo, p.scale), b = toScale(hi, p.scale)
  return (toScale(f, p.scale) - a) / (b - a)
}

/**
 * Magnitude columns. Column c covers samples [offset + c*hop, offset + (c+1)*hop) of pcm (anything outside
 * pcm is zero). A column longer than the FFT is covered by up to 64 consecutive FFT frames and keeps the
 * maximum, so short events survive coarse zoom. Result is [cols * rows] bytes, column after column, row 0 at the lowest frequency.
 */
export function computeColumns(pcm: Float32Array, offset: number, cols: number, p: SpecParams): Uint8Array {
  const n = p.fft, { win, norm } = plan(n), bins = n / 2 + 1, binHz = SAMPLE_RATE / n
  const re = new Float64Array(n), im = new Float64Array(n)
  const out = new Uint8Array(cols * p.rows)
  const sub = Math.max(1, Math.min(64, Math.round(p.hop / n)))
  const [lo, hi] = clampRange(p.fMin, p.fMax, p.scale)
  const a = toScale(lo, p.scale), b = toScale(hi, p.scale)
  const rowLo = new Float64Array(p.rows), rowHi = new Float64Array(p.rows)
  for (let r = 0; r < p.rows; r++) {
    rowLo[r] = fromScale(a + ((b - a) * r) / p.rows, p.scale) / binHz
    rowHi[r] = fromScale(a + ((b - a) * (r + 1)) / p.rows, p.scale) / binHz
  }
  const colPow = new Float64Array(bins)
  const dc = 1e-12
  for (let c = 0; c < cols; c++) {
    colPow.fill(0)
    for (let s = 0; s < sub; s++) {
      const centre = offset + c * p.hop + ((s + 0.5) * p.hop) / sub
      const start = Math.round(centre - n / 2)
      let any = false
      for (let i = 0; i < n; i++) {
        const k = start + i
        const v = k >= 0 && k < pcm.length ? pcm[k] : 0
        if (v !== 0) any = true
        re[i] = v * win[i]; im[i] = 0
      }
      if (!any) continue
      fft(re, im)
      for (let k = 0; k < bins; k++) { const q = (re[k] * re[k] + im[k] * im[k]) * norm * norm; if (q > colPow[k]) colPow[k] = q }
    }
    const base = c * p.rows
    for (let r = 0; r < p.rows; r++) {
      const l = rowLo[r], h = rowHi[r]
      let v: number
      if (h - l < 1) {
        const x = Math.min(bins - 1, Math.max(0, (l + h) / 2)), i = Math.floor(x), f = x - i
        v = colPow[i] * (1 - f) + colPow[Math.min(bins - 1, i + 1)] * f
      } else {
        v = 0
        for (let k = Math.ceil(l); k <= Math.min(bins - 1, Math.floor(h)); k++) if (colPow[k] > v) v = colPow[k]
      }
      out[base + r] = dbToQ(10 * Math.log10(v + dc))
    }
  }
  return out
}

// ---------- colour maps ----------
export type MapName = 'viridis' | 'magma' | 'inferno' | 'cividis' | 'grey'
export const MAP_NAMES: MapName[] = ['viridis', 'magma', 'inferno', 'cividis', 'grey']
const STOPS: Record<MapName, string[]> = {
  viridis: ['#440154', '#482878', '#3e4989', '#31688e', '#26828e', '#1f9e89', '#35b779', '#6ece58', '#b5de2b', '#fde725'],
  magma: ['#000004', '#180f3d', '#440f76', '#721f81', '#9e2f7f', '#cd4071', '#f1605d', '#fd9668', '#feca8d', '#fcfdbf'],
  inferno: ['#000004', '#1f0c48', '#550f6d', '#88226a', '#a83655', '#dd513a', '#f37819', '#fca50a', '#f6d746', '#fcffa4'],
  cividis: ['#00204d', '#31446b', '#666970', '#958f78', '#cbba69', '#ffe945'],
  grey: ['#000000', '#ffffff'],
}
const lutCache = new Map<MapName, Uint8Array>()
/** 256 RGB triples. */
export function colorLut(name: MapName): Uint8Array {
  let l = lutCache.get(name)
  if (l) return l
  const st = STOPS[name].map((h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)))
  l = new Uint8Array(256 * 3)
  for (let i = 0; i < 256; i++) {
    const x = (i / 255) * (st.length - 1), j = Math.min(st.length - 2, Math.floor(x)), f = x - j
    for (let c = 0; c < 3; c++) l[i * 3 + c] = Math.round(st[j][c] * (1 - f) + st[j + 1][c] * f)
  }
  lutCache.set(name, l)
  return l
}

export interface Display { floorDb: number; ceilDb: number; gainDb: number; map: MapName }
/** Byte value -> colour index, so painting is one table lookup per pixel. */
export function qTable(d: Display): Uint8Array {
  const t = new Uint8Array(256), span = Math.max(1, d.ceilDb - d.floorDb)
  for (let q = 0; q < 256; q++) t[q] = Math.min(255, Math.max(0, Math.round(((qToDb(q) + d.gainDb - d.floorDb) / span) * 255)))
  return t
}
/** RGBA pixels, image row 0 = highest frequency. */
export function paint(q: Uint8Array, cols: number, rows: number, d: Display): Uint8ClampedArray {
  const t = qTable(d), lut = colorLut(d.map), px = new Uint8ClampedArray(cols * rows * 4)
  for (let c = 0; c < cols; c++) for (let r = 0; r < rows; r++) {
    const o = ((rows - 1 - r) * cols + c) * 4, i = t[q[c * rows + r]] * 3
    px[o] = lut[i]; px[o + 1] = lut[i + 1]; px[o + 2] = lut[i + 2]; px[o + 3] = 255
  }
  return px
}

/** Percentiles of the bytes in several tiles, as dB. Used for auto-contrast. */
export function autoRange(tiles: Uint8Array[], lowPct = 5, highPct = 99.7): { floorDb: number; ceilDb: number } | null {
  const hist = new Uint32Array(256)
  let n = 0
  for (const t of tiles) for (let i = 0; i < t.length; i += 3) { hist[t[i]]++; n++ }
  if (!n) return null
  const at = (pct: number) => { let s = 0; const target = (pct / 100) * n; for (let q = 0; q < 256; q++) { s += hist[q]; if (s >= target) return q } return 255 }
  const lo = qToDb(at(lowPct)), hi = qToDb(at(highPct))
  return { floorDb: Math.round(lo), ceilDb: Math.round(Math.max(hi, lo + 20)) }
}

// ---------- tile geometry ----------
export const TILE_COLS = 256
export const MAX_LEVEL = 11
export interface TileSpec { level: number; hop: number; tileMs: number; hopMs: number }
/** Hop is 2^level milliseconds (16 samples * 2^level), never finer than the overlap setting asks for. */
export function tileSpec(msPerDevicePx: number, fftSize: number, overlap: number): TileSpec {
  const minHop = Math.max(16, 2 ** Math.floor(Math.log2(Math.max(1, fftSize * (1 - overlap)))))
  const minLevel = Math.log2(minHop / 16)
  const want = Math.floor(Math.log2(Math.max(1, msPerDevicePx)))
  const level = Math.min(MAX_LEVEL, Math.max(minLevel, want))
  return { level, hop: 16 << level, hopMs: 1 << level, tileMs: TILE_COLS * (1 << level) }
}
/** Tile indices covering [t0, t1) relative to origin. */
export function tilesFor(t0: number, t1: number, origin: number, tileMs: number): number[] {
  const a = Math.floor((t0 - origin) / tileMs), b = Math.floor((t1 - 1 - origin) / tileMs), out: number[] = []
  for (let i = a; i <= b && out.length < 64; i++) out.push(i)
  return out
}

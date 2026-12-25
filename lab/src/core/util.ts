/** Validation and small helpers shared by core/ and sync/. Everything from a zip or a peer goes through these. */
export const MAX_FILE_BYTES = 4 * 1024 ** 3
export const MAX_FILES_PER_NIGHT = 2000

/** A single path component: no slashes, no leading dot, no control characters. */
export function safeName(s: unknown): string | null {
  return typeof s === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_ ().+-]{0,120}$/.test(s) && !s.includes('..') ? s : null
}
export const safeId = safeName

/** Normalises a zip or folder path. Returns null for absolute paths, "..", drive letters and control characters. */
export function safePath(p: string): string[] | null {
  if (typeof p !== 'string' || p.length > 600 || /[\u0000-\u001f]/.test(p)) return null
  const parts = p.replace(/\\/g, '/').split('/').filter((x) => x && x !== '.')
  if (!parts.length || p.startsWith('/') || p.replace(/\\/g, '/').startsWith('/') || /^[A-Za-z]:/.test(p)) return null
  if (parts.some((x) => x === '..')) return null
  return parts
}

export const AUDIO_EXT = /\.(ogg|oga|opus|m4a|aac|mp3|wav|flac|webm|mp4|3gp|amr)$/i
export const SEG_RE = /^seg_\d+\.(ogg|m4a|wav)$/i
export const NIGHT_FILES = new Set(['levels.csv', 'events.log', 'session.json', 'index.csv'])
export const isNightFile = (n: string) => NIGHT_FILES.has(n) || SEG_RE.test(n)

export const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x)
export const str = (x: unknown, max: number): string => (typeof x === 'string' ? x.slice(0, max) : '')

export function b64urlEncode(b: Uint8Array): string {
  let s = ''
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000))
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
export function b64urlDecode(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('Not valid base64url')
  const t = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4))
  const out = new Uint8Array(t.length)
  for (let i = 0; i < t.length; i++) out[i] = t.charCodeAt(i)
  return out
}

export async function sha256(data: Blob | ArrayBuffer | Uint8Array): Promise<Uint8Array> {
  const buf = data instanceof Blob ? await data.arrayBuffer() : data instanceof Uint8Array ? data : new Uint8Array(data)
  return new Uint8Array(await crypto.subtle.digest('SHA-256', buf as BufferSource))
}
export const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
export const sha256Hex = async (d: Blob | ArrayBuffer | Uint8Array) => hex(await sha256(d))

export function uid(): string {
  const b = crypto.getRandomValues(new Uint8Array(12))
  return hex(b)
}

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])
/** Incremental SHA-256 (WebCrypto cannot hash a stream). Used to verify files before they are committed. */
export class Sha256 {
  private h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19])
  private buf = new Uint8Array(64)
  private n = 0 // bytes in buf
  private len = 0
  private w = new Uint32Array(64)
  update(d: Uint8Array): this {
    this.len += d.length
    let i = 0
    if (this.n) {
      const t = Math.min(64 - this.n, d.length)
      this.buf.set(d.subarray(0, t), this.n); this.n += t; i = t
      if (this.n < 64) return this
      this.block(this.buf, 0); this.n = 0
    }
    for (; i + 64 <= d.length; i += 64) this.block(d, i)
    if (i < d.length) { this.buf.set(d.subarray(i)); this.n = d.length - i }
    return this
  }
  private block(d: Uint8Array, o: number) {
    const w = this.w, h = this.h
    for (let i = 0; i < 16; i++) w[i] = (d[o + 4 * i] << 24) | (d[o + 4 * i + 1] << 16) | (d[o + 4 * i + 2] << 8) | d[o + 4 * i + 3]
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15], b = w[i - 2]
      w[i] = (((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3)) + w[i - 7] + (((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10)) + w[i - 16]
    }
    let [a, b, c, d2, e, f, g, hh] = h
    for (let i = 0; i < 64; i++) {
      const t1 = hh + (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) + ((e & f) ^ (~e & g)) + K[i] + w[i]
      const t2 = (((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) + ((a & b) ^ (a & c) ^ (b & c))
      hh = g; g = f; f = e; e = (d2 + t1) | 0; d2 = c; c = b; b = a; a = (t1 + t2) | 0
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d2; h[4] += e; h[5] += f; h[6] += g; h[7] += hh
  }
  hex(): string {
    const bits = this.len * 8, pad = new Uint8Array(((this.n < 56 ? 56 : 120) - this.n) + 8)
    pad[0] = 0x80
    new DataView(pad.buffer).setUint32(pad.length - 4, bits >>> 0); new DataView(pad.buffer).setUint32(pad.length - 8, Math.floor(bits / 2 ** 32))
    this.update(pad)
    return Array.from(this.h, (x) => x.toString(16).padStart(8, '0')).join('')
  }
}

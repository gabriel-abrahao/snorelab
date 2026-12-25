import { SAMPLE_RATE, type AudioSpan, type LevelRow, type Night, type NightFile } from '../types'
import { AUDIO_EXT, isNum, safeName } from './util'

/** Where a night's files can be read from: a folder in the store, the native bridge, or a test fixture. */
export interface FileSource { files: NightFile[]; blob(name: string): Promise<Blob> }

const lines = (t: string) => t.split(/\r?\n/).filter(Boolean)

export function parseLevels(text: string): LevelRow[] {
  const out: LevelRow[] = []
  for (const l of lines(text)) {
    const [t, rms, peak] = l.split(',').map(Number)
    if (isNum(t) && isNum(rms) && t > 1e11) out.push({ t, rms, peak: isNum(peak) ? peak : rms })
  }
  return out
}
export function parseEvents(text: string): { t: number; event: string }[] {
  const out: { t: number; event: string }[] = []
  for (const l of lines(text)) {
    const i = l.indexOf(',')
    const t = Number(l.slice(0, i))
    if (i > 0 && isNum(t)) out.push({ t, event: l.slice(i + 1).trim() })
  }
  return out
}
export function parseIndex(text: string): { file: string; offset: number; t: number }[] {
  const out: { file: string; offset: number; t: number }[] = []
  for (const l of lines(text)) {
    const [file, o, t] = l.split(',')
    const offset = Number(o), ms = Number(t)
    if (file && isNum(offset) && isNum(ms) && offset >= 0 && ms > 1e11 && /^\d+$/.test(o)) out.push({ file: file.trim(), offset, t: ms })
  }
  return out
}

/** Ogg Opus length in 16 kHz samples from the last granule position and the pre-skip. No decoding. */
export async function oggOpusSamples(blob: Blob): Promise<number | null> {
  const head = new Uint8Array(await blob.slice(0, 512).arrayBuffer())
  const m = findBytes(head, [0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64]) // OpusHead
  if (m < 0 || m + 12 > head.length) return null
  const preSkip = head[m + 10] | (head[m + 11] << 8)
  const tail = new Uint8Array(await blob.slice(Math.max(0, blob.size - 70000)).arrayBuffer())
  const dv = new DataView(tail.buffer)
  let pos = tail.length
  while ((pos = lastIndexOfOggS(tail, pos - 1)) >= 0) {
    if (pos + 27 > tail.length) continue
    const nseg = tail[pos + 26]
    if (pos + 27 + nseg > tail.length) continue
    let body = 0
    for (let i = 0; i < nseg; i++) body += tail[pos + 27 + i]
    if (pos + 27 + nseg + body > tail.length) continue // truncated page
    const g = dv.getBigUint64(pos + 6, true)
    if (g === 0xffffffffffffffffn) continue
    return Math.max(0, Math.round((Number(g) - preSkip) / 3))
  }
  return null
}
function findBytes(a: Uint8Array, pat: number[]): number {
  outer: for (let i = 0; i + pat.length <= a.length; i++) { for (let j = 0; j < pat.length; j++) if (a[i + j] !== pat[j]) continue outer; return i }
  return -1
}
function lastIndexOfOggS(a: Uint8Array, from: number): number {
  for (let i = Math.min(from, a.length - 4); i >= 0; i--) if (a[i] === 0x4f && a[i + 1] === 0x67 && a[i + 2] === 0x67 && a[i + 3] === 0x53) return i
  return -1
}

/** Samples at 16 kHz of a PCM WAV, from its header. */
export async function wavSamples(blob: Blob): Promise<number | null> {
  const b = new Uint8Array(await blob.slice(0, 4096).arrayBuffer())
  const dv = new DataView(b.buffer)
  const tag = (o: number) => String.fromCharCode(...b.subarray(o, o + 4))
  if (b.length < 44 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null
  let rate = 0, align = 0, o = 12
  while (o + 8 <= b.length) {
    const size = dv.getUint32(o + 4, true)
    if (tag(o) === 'fmt ' && o + 24 <= b.length) { rate = dv.getUint32(o + 12, true); align = dv.getUint16(o + 20, true) }
    if (tag(o) === 'data') {
      if (!rate || !align) return null
      const bytes = Math.min(size === 0 || size === 0xffffffff ? Infinity : size, blob.size - (o + 8))
      return Math.round((bytes / align) * (SAMPLE_RATE / rate))
    }
    o += 8 + size + (size & 1)
  }
  return null
}

export async function fileSamples(blob: Blob, name: string): Promise<number> {
  let n: number | null = null
  try {
    if (/\.(ogg|opus|oga)$/i.test(name)) n = await oggOpusSamples(blob)
    else if (/\.wav$/i.test(name)) n = await wavSamples(blob)
  } catch { /* fall through to decoding */ }
  if (n !== null) return n
  const { decodeBlob } = await import('./audio')
  return (await decodeBlob(blob)).length
}

async function text(src: FileSource, name: string): Promise<string> {
  if (!src.files.some((f) => f.name === name)) return ''
  try { return await (await src.blob(name)).text() } catch { return '' }
}

/** Builds a Night from a folder's files. Tolerates missing or truncated files. */
export async function parseNight(id: string, src: FileSource, opts: { origin?: Night['origin']; fallbackStartMs?: number } = {}): Promise<Night> {
  let session: Record<string, unknown> = {}
  try { session = JSON.parse(await text(src, 'session.json')) ?? {} } catch { /* truncated */ }
  const events = parseEvents(await text(src, 'events.log'))
  const index = parseIndex(await text(src, 'index.csv'))
  const levels = parseLevels(await text(src, 'levels.csv'))
  const audio = src.files.filter((f) => safeName(f.name) && AUDIO_EXT.test(f.name) && f.size > 0).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))

  const startedMs = isNum(session.started_unix_ms) ? session.started_unix_ms : levels.length ? levels[0].t - 1000 : events[0]?.t ?? opts.fallbackStartMs ?? Date.now()
  const opens = new Map<string, number>()
  for (const e of events) { const m = /^segment_open\s+(\S+)/.exec(e.event); if (m && !opens.has(m[1])) opens.set(m[1], e.t) }

  const spans: AudioSpan[] = []
  let cursor = startedMs
  for (const f of audio) {
    const total = await fileSamples(await src.blob(f.name), f.name)
    let runs = index.filter((r) => r.file === f.name && r.offset < total).sort((a, b) => a.offset - b.offset)
    if (!runs.length) runs = [{ file: f.name, offset: 0, t: opens.get(f.name) ?? cursor }]
    runs.forEach((r, i) => {
      const samples = (i + 1 < runs.length ? runs[i + 1].offset : total) - r.offset
      if (samples > 0) spans.push({ file: f.name, offsetSamples: r.offset, samples, startMs: r.t })
    })
    const last = spans[spans.length - 1]
    if (last && last.file === f.name) cursor = last.startMs + (last.samples * 1000) / SAMPLE_RATE
  }
  spans.sort((a, b) => a.startMs - b.startMs)

  const startMs = spans.length ? spans[0].startMs : startedMs
  const spanEnd = spans.length ? Math.max(...spans.map((s) => s.startMs + (s.samples * 1000) / SAMPLE_RATE)) : startMs
  const endMs = Math.round(Math.max(spanEnd, levels.length ? levels[levels.length - 1].t : 0, startMs))
  return {
    id, startMs: Math.round(startMs), endMs, device: typeof session.device === 'string' ? session.device.slice(0, 80) : '',
    origin: opts.origin ?? 'stored', files: src.files.map((f) => ({ name: f.name, size: f.size })), spans, note: '', updatedAt: Date.now(),
  }
}

/** levels.csv text from PCM, for audio that came without one. t marks the end of each second. */
export function levelsCsv(pcm: Float32Array, startMs: number): string {
  const rows = ['unix_ms,rms_dbfs,peak_dbfs']
  const db = (x: number) => (20 * Math.log10(Math.max(x, 1e-6))).toFixed(1)
  for (let s = 0; (s + 1) * SAMPLE_RATE <= pcm.length + SAMPLE_RATE / 2; s++) {
    let sum = 0, peak = 0
    const a = s * SAMPLE_RATE, e = Math.min(pcm.length, a + SAMPLE_RATE)
    for (let i = a; i < e; i++) { const v = pcm[i]; sum += v * v; if (Math.abs(v) > peak) peak = Math.abs(v) }
    if (e <= a) break
    rows.push(`${Math.round(startMs + (s + 1) * 1000)},${db(Math.sqrt(sum / (e - a)))},${db(peak)}`)
  }
  return rows.join('\n') + '\n'
}

/** Folder name to night id: the recorder's timestamp if the name contains one, else the name if usable. */
export function nightIdFromName(name: string): string | null {
  const m = /\d{4}-\d{2}-\d{2}_\d{6}/.exec(name)
  return m ? m[0] : safeName(name)
}

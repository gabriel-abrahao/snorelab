import { SAMPLE_RATE, type AudioSpan } from '../types'

export type Range = [number, number]
const spanRange = (s: AudioSpan): Range => [s.startMs, s.startMs + (s.samples / SAMPLE_RATE) * 1000]

/** Wall-clock ranges to play between from and to: the audio spans (gaps are skipped), optionally cut down to `only`. */
export function planSegments(spans: AudioSpan[], from: number, to: number, only?: Range[]): Range[] {
  let segs: Range[] = spans.map(spanRange).sort((a, b) => a[0] - b[0])
  if (only) {
    const cut: Range[] = []
    for (const s of segs) for (const o of only) { const a = Math.max(s[0], o[0]), b = Math.min(s[1], o[1]); if (b > a) cut.push([a, b]) }
    segs = cut.sort((a, b) => a[0] - b[0])
  }
  const out: Range[] = []
  for (const s of segs) {
    const a = Math.max(s[0], from), b = Math.min(s[1], to)
    if (b - a < 1) continue
    const last = out[out.length - 1]
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b)
    else out.push([a, b])
  }
  return out
}

/** Split segments into chunks of at most chunkMs. */
export function chunkSegments(segs: Range[], chunkMs: number): Range[] {
  const out: Range[] = []
  for (const [a, b] of segs) for (let t = a; t < b; t += chunkMs) out.push([t, Math.min(b, t + chunkMs)])
  return out
}

/** Moves `deltaMs` of recorded audio away from `from`, so gaps in the recording are stepped over. */
export function skipTime(spans: AudioSpan[], from: number, deltaMs: number): number {
  const segs = planSegments(spans, -Infinity, Infinity)
  if (!segs.length) return from
  let at = deltaMs
  for (const [a, b] of segs) at += Math.min(Math.max(from - a, 0), b - a)
  at = Math.max(0, at)
  for (const [a, b] of segs) { if (at < b - a) return a + at; at -= b - a }
  return segs[segs.length - 1][1]
}

export interface PlaySettings { rate: number; boostDb: number; highpassHz: number; loop: boolean }
export const DEFAULT_PLAY: PlaySettings = { rate: 1, boostDb: 0, highpassHz: 0, loop: false }
/** Plays fromMs to toMs. startMs begins inside that range; a loop still repeats all of it. */
export interface PlayRequest { fromMs: number; toMs: number; startMs?: number; only?: Range[]; spans: AudioSpan[] }
type Read = (startMs: number, endMs: number) => Promise<Float32Array>
interface Chunk { ctx0: number; ctx1: number; wall0: number; wall1: number }

export function softClip(n = 1024): Float32Array<ArrayBuffer> {
  const c = new Float32Array(n)
  for (let i = 0; i < n; i++) c[i] = Math.tanh(((i / (n - 1)) * 2 - 1) * 1.5) / Math.tanh(1.5) * 0.97
  return c
}

/** Plays wall-clock ranges of a night through a high-pass filter, gain and a limiter. */
export class Player {
  private ctx: AudioContext | null = null
  private hp!: BiquadFilterNode
  private gain!: GainNode
  private chunks: Chunk[] = []
  private sources = new Set<AudioBufferSourceNode>()
  private queue: Range[] = []
  private all: Range[] = []
  private nextAt = 0
  private timer: ReturnType<typeof setInterval> | undefined
  private busy = false
  private gen = 0
  private req: PlayRequest | null = null
  private last: number | null = null
  settings: PlaySettings = { ...DEFAULT_PLAY }
  playing = false
  error: string | null = null
  private listeners = new Set<() => void>()
  constructor(private readonly read: Read) {}

  onChange(f: () => void): () => void { this.listeners.add(f); return () => void this.listeners.delete(f) }
  private emit() { this.listeners.forEach((f) => f()) }

  private ensure(): AudioContext {
    if (this.ctx) return this.ctx
    const ctx = new AudioContext()
    this.hp = ctx.createBiquadFilter(); this.hp.type = 'highpass'
    this.gain = ctx.createGain()
    const comp = ctx.createDynamicsCompressor()
    comp.threshold.value = -8; comp.knee.value = 0; comp.ratio.value = 20; comp.attack.value = 0.002; comp.release.value = 0.12
    const clip = ctx.createWaveShaper(); clip.curve = softClip()
    this.hp.connect(this.gain).connect(comp).connect(clip).connect(ctx.destination)
    this.ctx = ctx
    this.apply()
    return ctx
  }
  private apply() {
    if (!this.ctx) return
    this.hp.frequency.value = Math.max(10, this.settings.highpassHz)
    this.gain.gain.value = 10 ** (this.settings.boostDb / 20)
  }

  /** Wall time at the playhead, or the place where it stopped, or null. */
  position(): number | null {
    if (!this.ctx || !this.playing) return this.last
    const now = this.ctx.currentTime
    for (let i = this.chunks.length - 1; i >= 0; i--) {
      const c = this.chunks[i]
      if (now >= c.ctx0) { const f = Math.min(1, (now - c.ctx0) / Math.max(1e-6, c.ctx1 - c.ctx0)); return (this.last = c.wall0 + f * (c.wall1 - c.wall0)) }
    }
    return this.last
  }

  update(p: Partial<PlaySettings>): void {
    const rateChanged = p.rate !== undefined && p.rate !== this.settings.rate
    this.settings = { ...this.settings, ...p }
    this.apply()
    if (rateChanged && this.playing && this.req) { const at = this.position() ?? this.req.fromMs; void this.start({ ...this.req, startMs: at }) }
  }

  /** Jumps while playing, optionally to a new range. Returns false, and keeps playing, when there is no audio from there on. */
  seek(startMs: number, range: Partial<PlayRequest> = {}): boolean {
    if (!this.playing || !this.req) return false
    const req = { ...this.req, ...range, startMs }
    if (!planSegments(req.spans, startMs, req.toMs, req.only).length) return false
    void this.start(req)
    return true
  }

  async start(req: PlayRequest): Promise<void> {
    this.halt()
    this.req = req
    this.all = chunkSegments(planSegments(req.spans, req.fromMs, req.toMs, req.only), 8000)
    const queue = chunkSegments(planSegments(req.spans, Math.max(req.fromMs, req.startMs ?? req.fromMs), req.toMs, req.only), 8000)
    if (!queue.length) { this.playing = false; this.error = 'There is no audio in that range.'; this.emit(); return }
    this.error = null
    const ctx = this.ensure()
    const gen = this.gen
    if (ctx.state === 'suspended') await ctx.resume()
    if (gen !== this.gen) return // stopped or restarted while the audio device woke up
    this.queue = queue
    this.nextAt = ctx.currentTime + 0.08
    this.playing = true
    this.last = queue[0][0]
    this.timer = setInterval(() => void this.pump(gen), 200)
    void this.pump(gen)
    this.emit()
  }

  private async pump(gen: number): Promise<void> {
    if (this.busy || gen !== this.gen || !this.ctx) return
    this.busy = true
    try {
      const ctx = this.ctx
      while (gen === this.gen && this.nextAt - ctx.currentTime < 5) {
        if (!this.queue.length) {
          if (this.settings.loop) this.queue = [...this.all]
          else break
        }
        const [a, b] = this.queue.shift()!
        const pcm = await this.read(a, b)
        if (gen !== this.gen) return
        if (!pcm.length) continue
        const buf = ctx.createBuffer(1, pcm.length, SAMPLE_RATE)
        buf.copyToChannel(pcm as Float32Array<ArrayBuffer>, 0)
        const src = ctx.createBufferSource()
        src.buffer = buf; src.playbackRate.value = this.settings.rate
        src.connect(this.hp)
        const at = Math.max(this.nextAt, ctx.currentTime)
        const dur = buf.duration / this.settings.rate
        src.start(at)
        this.sources.add(src); src.onended = () => this.sources.delete(src)
        this.chunks.push({ ctx0: at, ctx1: at + dur, wall0: a, wall1: b })
        if (this.chunks.length > 12) this.chunks.shift()
        this.nextAt = at + dur
      }
      if (gen === this.gen && !this.queue.length && !this.settings.loop && ctx.currentTime > this.nextAt + 0.05) { this.stop() }
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e)
      this.stop()
    } finally { this.busy = false }
  }

  private halt() {
    this.gen++
    clearInterval(this.timer)
    for (const s of this.sources) { try { s.stop() } catch { /* already ended */ } }
    this.sources.clear(); this.chunks = []
  }
  stop(): void {
    const at = this.position()
    this.halt()
    this.last = at
    this.playing = false
    this.emit()
  }
  dispose(): void { this.halt(); void this.ctx?.close(); this.ctx = null; this.playing = false }
}

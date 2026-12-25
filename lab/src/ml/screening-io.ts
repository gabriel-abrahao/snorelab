import { readPcm } from '../core/audio'
import { store } from '../core/store'
import type { Analysis, Label, Night, ModelBundle } from '../types'
import { audioRuns, eventLabels, screenNight, union, type Envelope, type ScreenOptions, type ScreenResult } from './screening'
import { roleOf } from './roles'

/** 100 ms RMS envelope in dB of a PCM stretch (10 Hz). */
export function pcmEnvelope(pcm: Float32Array, t0: number): Envelope {
  const step = 1600, n = Math.floor(pcm.length / step), env = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    let s = 0
    for (let j = i * step; j < (i + 1) * step; j++) s += pcm[j] * pcm[j]
    env[i] = 10 * Math.log10(s / step + 1e-12)
  }
  return { t0, fs: 10, env }
}

/** Up to `max` stretches of 90 s with the densest breathing or snoring, read from the audio at 10 Hz. Failures are skipped. */
export async function loadEnvelopes(night: Night, a: Analysis, events: Label[], max = 24): Promise<Envelope[]> {
  const breath = union(events.filter(l => !l.negative && (roleOf(l.cls) === 'snoring' || roleOf(l.cls) === 'breathing')).map(l => [l.startMs, l.endMs] as [number, number]))
  const L = 90e3, blocks: { t: number; d: number }[] = []
  for (const [s, e] of audioRuns(a)) for (let t = s; t + L <= e; t += L) {
    const d = breath.reduce((x, [bs, be]) => x + Math.max(0, Math.min(be, t + L) - Math.max(bs, t)), 0) / L
    if (d >= 0.5) blocks.push({ t, d })
  }
  blocks.sort((x, y) => y.d - x.d)
  const out: Envelope[] = []
  for (const b of blocks.slice(0, max)) {
    try { out.push(pcmEnvelope(await readPcm(night, b.t, b.t + L), b.t)) } catch { break }
  }
  return out
}

export interface NightScreen { result: ScreenResult; events: Label[] }

/** Everything the Screening and Trends views need for one night. `audio: false` skips reading audio. */
export async function screenFromStore(night: Night, model: ModelBundle | null, opts: ScreenOptions = {}, audio = true, a?: Analysis): Promise<NightScreen | null> {
  const [an, levels, labels, settings] = await Promise.all([a ?? store.analysis(night.id), store.levels(night.id), store.labels(night.id), store.settings()])
  if (!an) return null
  const ev = eventLabels(an, labels, model, settings.classes)
  const env = audio ? await loadEnvelopes(night, an, ev.labels).catch(() => []) : []
  return { result: screenNight(an, levels, ev.labels, { ...opts, roles: ev.roles }, env), events: ev.labels }
}

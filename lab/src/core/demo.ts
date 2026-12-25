import { SAMPLE_RATE } from '../types'
import { levelsCsv } from './parse'
import { store as defaultStore, type FullStore } from './store'

export const DEMO_ID = 'demo_night'
const R = SAMPLE_RATE

function rng(seed: number) {
  return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
}
export function encodeWav(pcm: Float32Array): Blob {
  const buf = new ArrayBuffer(44 + pcm.length * 2), dv = new DataView(buf)
  const tag = (o: number, s: string) => [...s].forEach((c, i) => dv.setUint8(o + i, c.charCodeAt(0)))
  tag(0, 'RIFF'); dv.setUint32(4, 36 + pcm.length * 2, true); tag(8, 'WAVEfmt ')
  dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true); dv.setUint32(24, R, true); dv.setUint32(28, R * 2, true)
  dv.setUint16(32, 2, true); dv.setUint16(34, 16, true); tag(36, 'data'); dv.setUint32(40, pcm.length * 2, true)
  for (let i = 0; i < pcm.length; i++) dv.setInt16(44 + i * 2, Math.max(-1, Math.min(1, pcm[i])) * 32767, true)
  return new Blob([buf], { type: 'audio/wav' })
}

/** 4 minutes of synthetic bedroom sound: snoring, a pause with a gasp, coughs, speech-like sound, and a dropped stretch. */
export function synthDemo(seconds = 240): Float32Array {
  const rand = rng(7), out = new Float32Array(seconds * R)
  const db = (d: number) => Math.pow(10, d / 20)
  let lp = 0
  for (let i = 0; i < out.length; i++) { // room noise: low-passed noise plus a fan hum
    lp += 0.08 * ((rand() * 2 - 1) - lp)
    out[i] = lp * db(-34) + Math.sin((2 * Math.PI * 120 * i) / R) * db(-62)
  }
  const burst = (t0: number, len: number, amp: number, f0: number, noise: number) => {
    const a = Math.floor(t0 * R), n = Math.floor(len * R)
    let ph = 0, l2 = 0
    for (let i = 0; i < n && a + i < out.length; i++) {
      const x = i / n, env = Math.sin(Math.PI * x) ** 1.5
      ph += (2 * Math.PI * f0 * (1 + 0.04 * Math.sin(i / 900))) / R
      let h = 0
      for (let k = 1; k <= 14; k++) h += Math.sin(k * ph) / k
      l2 += 0.25 * ((rand() * 2 - 1) - l2)
      const flutter = 0.6 + 0.4 * Math.sin((2 * Math.PI * 28 * i) / R)
      out[a + i] += env * amp * (h * 0.35 * flutter + l2 * noise)
    }
  }
  const noiseBurst = (t0: number, len: number, amp: number) => {
    const a = Math.floor(t0 * R), n = Math.floor(len * R)
    let l = 0
    for (let i = 0; i < n && a + i < out.length; i++) { l += 0.6 * ((rand() * 2 - 1) - l); out[a + i] += Math.sin((Math.PI * i) / n) * amp * l }
  }
  const snoring = (from: number, to: number, amp: number, f0: number) => {
    for (let t = from; t + 1.6 < to; t += 4.2 + rand() * 0.4) { burst(t, 1.4, amp, f0, 1.2); noiseBurst(t + 2.4, 0.8, amp * 0.12) }
  }
  snoring(2, 60, db(-24), 95); snoring(76, 150, db(-21), 85); snoring(170, 200, db(-26), 100)
  noiseBurst(74.2, 0.6, db(-14)) // gasp after the pause
  noiseBurst(205, 0.25, db(-12)); noiseBurst(206.2, 0.3, db(-13)) // coughs
  for (let s = 214; s < 224; s += 0.35) burst(s, 0.28 + rand() * 0.1, db(-26), 110 + rand() * 90, 0.3) // speech-like
  return out
}

/** Generates the demo night once (returns the existing one if present). */
export async function createDemoNight(st: FullStore = defaultStore): Promise<string> {
  if (await st.night(DEMO_ID)) return DEMO_ID
  const pcm = synthDemo()
  const startMs = Math.floor((Date.now() - 9 * 3600e3) / 1000) * 1000
  const drop = [150 * R, 170 * R], cut = 120 * R
  const f1 = pcm.subarray(0, cut), f2 = new Float32Array(pcm.length - cut - (drop[1] - drop[0]))
  f2.set(pcm.subarray(cut, drop[0])); f2.set(pcm.subarray(drop[1]), drop[0] - cut)
  const at = (s: number) => startMs + Math.round((s * 1000) / R)
  await st.writeFile(DEMO_ID, 'seg_001.wav', encodeWav(f1))
  await st.writeFile(DEMO_ID, 'seg_002.wav', encodeWav(f2))
  await st.writeFile(DEMO_ID, 'levels.csv', new Blob([levelsCsv(pcm, startMs)]))
  await st.writeFile(DEMO_ID, 'index.csv', new Blob([`file,offset_samples,unix_ms\nseg_001.wav,0,${at(0)}\nseg_002.wav,0,${at(cut)}\nseg_002.wav,${drop[0] - cut},${at(drop[1])}\n`]))
  await st.writeFile(DEMO_ID, 'events.log', new Blob([`${startMs},start\n${startMs},segment_open seg_001.wav\n${at(cut)},segment_open seg_002.wav\n${at(pcm.length)},stop\n`]))
  await st.writeFile(DEMO_ID, 'session.json', new Blob([JSON.stringify({ started_unix_ms: startMs, device: 'Demo (synthetic sound)', sample_rate: R })]))
  const { parseNight } = await import('./parse')
  const files = [] as { name: string; size: number }[]
  for (const name of ['seg_001.wav', 'seg_002.wav', 'levels.csv', 'index.csv', 'events.log', 'session.json']) files.push({ name, size: (await st.fileSize(DEMO_ID, name)) ?? 0 })
  const n = await parseNight(DEMO_ID, { files, blob: (f) => st.readFile(DEMO_ID, f) })
  n.note = 'Built-in demo with synthetic sound. Safe to delete.'
  const old = (await st.rawNights()).find((x) => x.id === DEMO_ID)
  n.updatedAt = Math.max(Date.now(), (old?.updatedAt ?? 0) + 1)
  await st.mergeNight(n)
  return DEMO_ID
}

import { store } from '../core/store'
import type { Night } from '../types'
import { screenFromStore } from './screening-io'

export interface NightSummary {
  nightId: string; startMs: number; audioH: number; snoringMin: number; snoringShare: number | null
  candidatesPerHour: number | null; candidates: number; medianDb: number | null; snoreDb: number | null; breathingRate: number | null
}

const KEY = 'snorelab.trends.v1'
type Cache = Record<string, { stamp: string; s: NightSummary }>
const read = (): Cache => { try { return JSON.parse(localStorage.getItem(KEY) ?? '{}') } catch { return {} } }
const write = (c: Cache) => { try { localStorage.setItem(KEY, JSON.stringify(c)) } catch { /* full or private mode */ } }
export function invalidateTrend(nightId: string) { const c = read(); delete c[nightId]; write(c) }

/** Summary of one night, or null when it has not been analysed. Cached until the night, labels or model change. */
export async function summariseNight(n: Night): Promise<NightSummary | null> {
  const [labels, settings] = await Promise.all([store.labels(n.id), store.settings()])
  const stamp = [n.updatedAt, labels.length, Math.max(0, ...labels.map(l => l.updatedAt)), settings.activeModelId, settings.preprocess.targetRmsDb, settings.preprocess.maxGainDb].join('|')
  const cache = read()
  if (cache[n.id]?.stamp === stamp) return cache[n.id].s
  const model = (await store.models()).find(m => m.id === settings.activeModelId) ?? null
  const r = await screenFromStore(n, model, {}, false)
  if (!r) return null
  const x = r.result
  const s: NightSummary = {
    nightId: n.id, startMs: n.startMs, audioH: x.audioMs / 3.6e6, snoringMin: x.snoringMs / 60000, snoringShare: x.snoringShare,
    candidatesPerHour: x.candidatesPerHour, candidates: x.candidates.length, medianDb: x.loudness?.p50 ?? null, snoreDb: x.snoringLoudness?.p50 ?? null,
    breathingRate: x.breathing.ratePerMin,
  }
  cache[n.id] = { stamp, s }
  write(cache)
  return s
}

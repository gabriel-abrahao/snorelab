import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { store } from '../../core/store'
import { analyseNight } from '../../ml/engine'
import { candidateLabels, confirmLabel, eventLabels, rejectLabel, replaceCandidates, screenNight, type Candidate, type Envelope } from '../../ml/screening'
import { loadEnvelopes } from '../../ml/screening-io'
import { invalidateTrend } from '../../ml/trends'
import { roleOf } from '../../ml/roles'
import { ZERO_SHOT } from '../../ml/suggest'
import { BarChart, Details, Tile, clock, day, db, duration, num, pct, useLive } from '../../ml/ui-common'
import type { Analysis, Label, Preprocess, Progress } from '../../types'
import { go, type ViewProps } from '../router'

const SENS = { low: 1.5, normal: 1, high: 0.6 } as const
const confLabel = { high: 'Stronger', medium: 'Possible', low: 'Weak' } as const

type Status = 'new' | 'saved' | 'confirmed' | 'rejected'
function statusOf(c: Candidate, apnea: Label[]): { status: Status; label?: Label } {
  const mid = (c.startMs + c.endMs) / 2
  const l = apnea.find(x => x.startMs <= mid && x.endMs >= mid) ?? apnea.find(x => x.startMs < c.endMs && x.endMs > c.startMs)
  if (!l) return { status: 'new' }
  return { status: l.source === 'user' ? (l.negative ? 'rejected' : 'confirmed') : 'saved', label: l }
}

function CandidateRow({ c, nightId, st, onJudge, onClear }: { c: Candidate; nightId: string; st: ReturnType<typeof statusOf>; onJudge: (c: Candidate, ok: boolean) => void; onClear: (l: Label) => void }) {
  return (
    <li class="card stack" style={{ listStyle: 'none', margin: 0 }}>
      <div class="row" style={{ flexWrap: 'wrap', gap: 8 }}>
        <strong class="grow">{clock(c.startMs, true)} · {Math.round(c.durationS)} s</strong>
        <span class="badge">{confLabel[c.confidence]}</span>
        {st.status !== 'new' && <span class="badge">{st.status === 'saved' ? 'Saved' : st.status === 'confirmed' ? 'You confirmed' : 'You rejected'}</span>}
      </div>
      <div class="muted">{c.reasons.length ? c.reasons.join(' · ') : 'No supporting signs besides the quiet stretch'}</div>
      <div class="toolbar" style={{ flexWrap: 'wrap', gap: 8 }}>
        <button class="btn" onClick={() => go(`night/${encodeURIComponent(nightId)}?t=${Math.round(c.startMs - 15000)}`)}>Listen</button>
        {st.status !== 'confirmed' && <button class="btn primary" onClick={() => onJudge(c, true)}>Confirm</button>}
        {st.status !== 'rejected' && <button class="btn" onClick={() => onJudge(c, false)}>Reject</button>}
        {st.label && <button class="btn" onClick={() => onClear(st.label!)}>{st.status === 'saved' ? 'Remove' : 'Undo'}</button>}
      </div>
    </li>
  )
}

export function Screening({ nightId }: ViewProps) {
  const { data: base, error: loadError } = useLive(async () => {
    const [nights, settings, models] = await Promise.all([store.nights(), store.settings(), store.models()])
    return { nights, settings, models }
  })
  const night = base?.nights.find(n => n.id === nightId) ?? (nightId ? undefined : base?.nights[0])
  const labelsLive = useLive(() => (night ? store.labels(night.id) : Promise.resolve([] as Label[])), [night?.id])
  const levelsLive = useLive(() => (night ? store.levels(night.id) : Promise.resolve([])), [night?.id])

  const [version, setVersion] = useState(0)
  const [an, setAn] = useState<Analysis | null | undefined>(undefined)
  const [envs, setEnvs] = useState<Envelope[]>([])
  const [sens, setSens] = useState<keyof typeof SENS>('normal')
  const [busy, setBusy] = useState(false)
  const [prog, setProg] = useState<Progress | null>(null)
  const [info, setInfo] = useState('')
  const [err, setErr] = useState('')
  const [gainOn, setGainOn] = useState(true)
  const [target, setTarget] = useState(-25)
  const [maxGain, setMaxGain] = useState(40)
  const abort = useRef<AbortController | null>(null)

  const pre = base?.settings.preprocess
  useEffect(() => { if (pre) { setGainOn(pre.targetRmsDb != null); if (pre.targetRmsDb != null) setTarget(pre.targetRmsDb); setMaxGain(pre.maxGainDb) } }, [pre?.targetRmsDb, pre?.maxGainDb])

  useEffect(() => {
    let dead = false
    setAn(undefined); setEnvs([])
    if (night) store.analysis(night.id).then(a => { if (!dead) setAn(a ?? null) }, e => { if (!dead) { setAn(null); setErr(String(e?.message ?? e)) } })
    return () => { dead = true }
  }, [night?.id, version])

  const model = base?.models.find(m => m.id === base.settings.activeModelId) ?? null
  const zeroShot = useMemo(() => Object.fromEntries(Object.entries(ZERO_SHOT).map(([k, v]) => [k, Math.min(0.95, v * SENS[sens])])), [sens])
  const labels = labelsLive.data
  const ev = useMemo(() => (an && labels ? eventLabels(an, labels, model, base?.settings.classes, { zeroShot }) : null), [an, labels, model?.id, sens, base?.settings.classes])
  const result = useMemo(() => (an && ev && levelsLive.data ? screenNight(an, levelsLive.data, ev.labels, { roles: ev.roles }, envs) : null), [an, ev, levelsLive.data, envs])

  // Reading audio for a finer breathing rate is slow, so do it after the first numbers are on screen.
  const evKey = ev ? `${model?.id}|${sens}|${ev.labels.length}` : ''
  useEffect(() => {
    if (!night || !an || !ev) return
    let dead = false
    loadEnvelopes(night, an, ev.labels).then(e => { if (!dead) setEnvs(e) }, () => {})
    return () => { dead = true }
  }, [night?.id, an, evKey])

  if (!base) return <div class="stack">{loadError ? <p class="error">{loadError}</p> : <p class="muted">Loading</p>}</div>
  const { nights, settings } = base
  const apneaLabels = (labels ?? []).filter(l => roleOf(l.cls, settings.classes.find(c => c.id === l.cls)?.name) === 'apnea' && !l.deleted)

  const analyse = async () => {
    if (!night) return
    const p: Preprocess = { targetRmsDb: gainOn ? target : null, maxGainDb: maxGain }
    const ctl = new AbortController(); abort.current = ctl
    setBusy(true); setErr(''); setProg({ done: 0, total: 1, note: 'Starting' })
    try {
      await store.saveSettings({ preprocess: p })
      await analyseNight(night, p, setProg, ctl.signal, { onInfo: i => setInfo(`${i.backend === 'webgpu' ? 'GPU' : 'CPU'}, ${i.workers} worker${i.workers > 1 ? 's' : ''}${i.note ? '. ' + i.note : ''}`) })
      invalidateTrend(night.id)
      setVersion(v => v + 1)
    } catch (e) { setErr((e as Error).name === 'AbortError' ? 'Analysis cancelled.' : (e as Error).message) }
    finally { setBusy(false); abort.current = null }
  }

  const judge = async (c: Candidate, ok: boolean) => {
    if (!night) return
    const cur = statusOf(c, apneaLabels).label
    const base_ = cur ?? candidateLabels(night.id, [c], settings.classes)[0]
    await store.putLabels([ok ? confirmLabel(base_) : rejectLabel(base_)])
    invalidateTrend(night.id)
  }
  const clear = async (l: Label) => { await store.deleteLabels([l.id]); if (night) invalidateTrend(night.id) }
  const saveAll = async () => {
    if (!night || !result) return
    const { put, remove } = replaceCandidates(apneaLabels, candidateLabels(night.id, result.candidates, settings.classes))
    if (remove.length) await store.deleteLabels(remove)
    if (put.length) await store.putLabels(put)
  }

  const num_ = (set: (n: number) => void) => (e: Event) => { const v = Number((e.target as HTMLInputElement).value); if (Number.isFinite(v)) set(v) }
  const analysedWith = an?.preprocess
  const r = result
  const cByConf = r ? { high: r.candidates.filter(c => c.confidence === 'high').length, medium: r.candidates.filter(c => c.confidence === 'medium').length } : null

  return (
    <div class="stack">
      <h2 style={{ margin: 0 }}>Screening</h2>
      <div class="card stack" role="note">
        <strong>Audio-only hints, not a diagnosis.</strong>
        <span>This looks at sound only. It cannot tell sleep apnea from quiet breathing, from a person who left the bed, or from a microphone that missed the breathing. It does not give a severity. If you are worried about your breathing during sleep, talk to a doctor.</span>
      </div>

      <label class="stack" style={{ gap: 4 }}>Night
        <select style={{ minHeight: 44 }} value={night?.id ?? ''} onChange={e => go(`screening/${encodeURIComponent((e.target as HTMLSelectElement).value)}`)}>
          {!night && <option value="">Pick a night</option>}
          {nights.map(n => <option key={n.id} value={n.id}>{day(n.startMs)} {clock(n.startMs)}</option>)}
        </select>
      </label>
      {!nights.length && <p class="muted">No nights yet. Import or record one first.</p>}
      {nightId && !night && nights.length > 0 && <p class="error">That night was not found.</p>}

      {night && (
        <section class="card stack" aria-labelledby="s-an">
          <h3 id="s-an" style={{ margin: 0 }}>Analysis</h3>
          {an === undefined && <p class="muted">Loading</p>}
          {an === null && <p>This night has not been analysed yet. Analysis listens to the whole night once and takes a few minutes. It never leaves this device.</p>}
          {an && analysedWith && <p class="muted" style={{ margin: 0 }}>Analysed with {analysedWith.targetRmsDb == null ? 'no gain' : `gain to ${analysedWith.targetRmsDb} dBFS, up to +${analysedWith.maxGainDb} dB`}. {an.startMs.length} windows.</p>}
          <Details summary="Gain settings">
            <div class="stack" style={{ paddingTop: 8 }}>
              <p class="muted" style={{ margin: 0 }}>Bedroom audio is very quiet, and the sound model mistakes it for silence. Each short window is boosted to a steady level before it is analysed. Change this and analyse again.</p>
              <label style={{ minHeight: 40, display: 'flex', alignItems: 'center', gap: 6 }}><input type="checkbox" checked={gainOn} disabled={busy} onChange={() => setGainOn(!gainOn)} /> Boost quiet audio</label>
              <label class="stack" style={{ gap: 4 }}>Target level (dBFS)<input type="number" min="-60" max="-5" value={target} disabled={!gainOn || busy} style={{ minHeight: 40 }} onInput={num_(setTarget)} /></label>
              <label class="stack" style={{ gap: 4 }}>Largest boost (dB)<input type="number" min="0" max="60" value={maxGain} disabled={!gainOn || busy} style={{ minHeight: 40 }} onInput={num_(setMaxGain)} /></label>
            </div>
          </Details>
          <div class="toolbar" style={{ flexWrap: 'wrap', gap: 8 }}>
            <button class="btn primary" disabled={busy} onClick={analyse}>{an ? 'Analyse again' : 'Analyse this night'}</button>
            {busy && <button class="btn" onClick={() => abort.current?.abort()}>Cancel</button>}
          </div>
          {busy && prog && <div><progress class="progress" max={prog.total} value={prog.done} aria-label="Analysis progress" style={{ width: '100%' }} /><div class="muted" role="status">{prog.note} · {prog.total ? Math.round((prog.done / prog.total) * 100) : 0}%</div></div>}
          {info && <div class="muted">{info}</div>}
          {err && <p class="error" role="alert">{err}</p>}
        </section>
      )}

      {r && night && (
        <>
          <div class="row" style={{ flexWrap: 'wrap', gap: 8 }} role="group" aria-label="Summary">
            <Tile label="Audio recorded" value={duration(r.audioMs)} />
            <Tile label="Snoring" value={duration(r.snoringMs)} hint={`${pct(r.snoringShare)} of recorded audio`} />
            <Tile label="Loudness" value={db(r.loudness?.p50)} hint={r.loudness ? `Median. Loud end ${db(r.loudness.p90)}. Snoring ${db(r.snoringLoudness?.p50)}` : undefined} />
            <Tile label="Breathing rate" value={r.breathing.ratePerMin == null ? 'n/a' : `${r.breathing.ratePerMin.toFixed(0)} /min`} hint={r.breathing.ratePerMin == null ? 'Not clear enough to estimate' : `${r.breathing.low?.toFixed(0)} to ${r.breathing.high?.toFixed(0)} typical, from ${r.breathing.segments} stretches`} />
            <Tile label="Candidate pauses per recorded hour" value={r.candidatesPerHour == null ? 'n/a' : num(r.candidatesPerHour, 1)} hint={`${r.candidates.length} listed${cByConf ? `, ${cByConf.high} stronger, ${cByConf.medium} possible` : ''}`} />
          </div>
          {r.notes.map((t, i) => <p key={i} class="muted" style={{ margin: 0 }}>{t}</p>)}
          {r.quietStretches.count > 0 && <p class="muted" style={{ margin: 0 }}>{r.quietStretches.count} quiet stretch{r.quietStretches.count > 1 ? 'es' : ''} over 2 minutes ({duration(r.quietStretches.ms)}) are not listed. They look more like an empty bed or a very quiet room than a pause.</p>}

          <section class="card stack" aria-labelledby="s-ev">
            <h3 id="s-ev" style={{ margin: 0 }}>What counts as a sound event</h3>
            <p class="muted" style={{ margin: 0 }}>{model ? `Using your model "${model.name}", plus the built-in sound model for classes it does not cover.` : 'Using the built-in sound model.'} Your own labels always count.</p>
            {!model && (
              <label class="stack" style={{ gap: 4 }}>Sensitivity
                <select style={{ minHeight: 44 }} value={sens} onChange={e => setSens((e.target as HTMLSelectElement).value as keyof typeof SENS)}>
                  <option value="low">Fewer events</option><option value="normal">Normal</option><option value="high">More events</option>
                </select>
              </label>
            )}
          </section>

          <section class="stack" aria-labelledby="s-cand">
            <div class="row" style={{ flexWrap: 'wrap', gap: 8 }}>
              <h3 id="s-cand" class="grow" style={{ margin: 0 }}>Candidate pauses ({r.candidates.length})</h3>
              {r.candidates.length > 0 && <button class="btn" onClick={saveAll}>Save as labels</button>}
            </div>
            <p class="muted" style={{ margin: 0 }}>A stretch of at least 10 seconds with no breathing or snoring sound between two sound events. Stretches with no audio are never counted. Listen to each one, then confirm or reject it. Your answers can later be used to train a model.</p>
            {!r.candidates.length && <p>No candidate pauses found.</p>}
            <ul class="stack" style={{ padding: 0, margin: 0 }}>
              {r.candidates.map(c => <CandidateRow key={c.startMs} c={c} nightId={night.id} st={statusOf(c, apneaLabels)} onJudge={judge} onClear={clear} />)}
            </ul>
          </section>

          <section class="card stack" aria-labelledby="s-hr">
            <h3 id="s-hr" style={{ margin: 0 }}>By hour</h3>
            <BarChart title="Snoring minutes" unit="min" data={r.hourly.map(h => ({ label: clock(h.startMs), value: h.snoringMin }))} />
            <BarChart title="Candidate pauses" unit="pauses" data={r.hourly.map(h => ({ label: clock(h.startMs), value: h.candidates }))} />
            <Details summary="Show as a table">
              <div style={{ overflowX: 'auto' }}>
                <table class="table">
                  <thead><tr><th>From</th><th>Audio</th><th>Snoring</th><th>Pauses</th><th>Loudness</th></tr></thead>
                  <tbody>{r.hourly.map(h => <tr key={h.index}><td>{clock(h.startMs)}</td><td>{Math.round(h.audioMin)} min</td><td>{Math.round(h.snoringMin)} min</td><td>{h.candidates}</td><td>{db(h.medianDb)}</td></tr>)}</tbody>
                </table>
              </div>
            </Details>
          </section>
        </>
      )}
    </div>
  )
}

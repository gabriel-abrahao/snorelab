import { useEffect, useMemo, useState } from 'preact/hooks'
import { readPcm } from '../../core/audio'
import { store } from '../../core/store'
import { DEFAULT_GATE, type GateResult } from '../../dsp/gate'
import { runGateFast } from '../../dsp/gatefast'
import { computeFrames, droppedPrefix, gateStats, lossIn, maskRanges, type FrameSet } from '../../dsp/frames'
import { Player, type Range } from '../../dsp/player'
import { TileEngine } from '../../dsp/tiles'
import { roleOf } from '../../ml/roles'
import type { GateParams, Label } from '../../types'
import { Dialog, NightPicker, ProgressBar, errText, fmtClock, fmtDate, fmtDur, toast, useSettings, useStoreData } from '../kit'
import { GatePlot } from '../night/GatePlot'
import { Workbench } from '../night/Workbench'
import { DEFAULT_LAYERS, loadDisplay, saveDisplay, classOf, type DisplaySettings, type Sel } from '../night/model'
import { clampView, type View } from '../night/viewport'
import { hrefFor, type ViewProps } from '../router'

type Num = Exclude<keyof GateParams, 'mode'>
interface Field { key: Num; label: string; min: number; max: number; step: number; sMin: number; sMax: number; hint: string }
// Names match the Kotlin app. Hard limits match GateLimits in SilenceGate.kt.
const fields = (mode: GateParams['mode']): Field[] => [
  { key: 'thresholdDb', label: 'Threshold (dB)', min: mode === 'absolute' ? -120 : 0, max: mode === 'absolute' ? 0 : 40, step: 0.5, sMin: mode === 'absolute' ? -100 : 0, sMax: mode === 'absolute' ? -10 : 25, hint: mode === 'absolute' ? 'Sound must reach this level (dBFS).' : 'How far above the noise floor sound must rise.' },
  { key: 'hysteresisDb', label: 'Hysteresis (dB)', min: 0, max: 30, step: 0.5, sMin: 0, sMax: 12, hint: 'Sound must fall this far below the threshold to close the gate.' },
  { key: 'floorPercentile', label: 'Floor percentile', min: 1, max: 99, step: 1, sMin: 1, sMax: 50, hint: 'Which quiet level counts as the noise floor.' },
  { key: 'floorWindowS', label: 'Floor window (s)', min: 10, max: 600, step: 5, sMin: 10, sMax: 600, hint: 'How far back the noise floor looks.' },
  { key: 'minActiveMs', label: 'Minimum sound (ms)', min: 100, max: 5000, step: 100, sMin: 100, sMax: 2000, hint: 'Shorter blips are ignored.' },
  { key: 'preRollS', label: 'Pre-roll (s)', min: 0, max: 30, step: 0.5, sMin: 0, sMax: 10, hint: 'Audio kept before a sound.' },
  { key: 'postRollS', label: 'Post-roll (s)', min: 0, max: 120, step: 0.5, sMin: 0, sMax: 30, hint: 'Audio kept after a sound.' },
  { key: 'minGapS', label: 'Shortest gap to cut (s)', min: 0, max: 300, step: 1, sMin: 0, sMax: 120, hint: 'Quiet stretches shorter than this are kept.' },
]
const PRESETS: { name: string; p: GateParams }[] = [
  { name: 'Default', p: DEFAULT_GATE },
  { name: 'Gentle (keep more)', p: { ...DEFAULT_GATE, thresholdDb: 5, hysteresisDb: 4, preRollS: 3, postRollS: 12, minGapS: 30 } },
  { name: 'Tight (save space)', p: { ...DEFAULT_GATE, thresholdDb: 12, preRollS: 1, postRollS: 3, minGapS: 8 } },
  { name: 'Absolute -50 dBFS', p: { ...DEFAULT_GATE, mode: 'absolute', thresholdDb: -50 } },
]
const fmtNum = (x: number) => String(Math.round(x * 100) / 100)
export const gateText = (p: GateParams) => [
  `Mode: ${p.mode === 'relative' ? 'relative (dB above the noise floor)' : 'absolute (dBFS)'}`,
  `Threshold (dB): ${fmtNum(p.thresholdDb)}`, `Hysteresis (dB): ${fmtNum(p.hysteresisDb)}`, `Floor percentile: ${fmtNum(p.floorPercentile)}`,
  `Floor window (s): ${fmtNum(p.floorWindowS)}`, `Minimum sound (ms): ${fmtNum(p.minActiveMs)}`, `Pre-roll (s): ${fmtNum(p.preRollS)}`,
  `Post-roll (s): ${fmtNum(p.postRollS)}`, `Shortest gap to cut (s): ${fmtNum(p.minGapS)}`,
].join('\n')

export function Silence({ nightId }: ViewProps) {
  if (!nightId) return <NightPicker route="silence" title="Open a night in the silence lab" />
  return <Lab key={nightId} nightId={nightId} />
}

function Lab({ nightId }: { nightId: string }) {
  const nightQ = useStoreData(() => store.night(nightId), [nightId], ['night'])
  const levelsQ = useStoreData(() => store.levels(nightId), [nightId], ['night'])
  const labelsQ = useStoreData(() => store.labels(nightId), [nightId], ['label'])
  const anaQ = useStoreData(() => store.analysis(nightId), [nightId], ['night'])
  const modelsQ = useStoreData(() => store.models(), [], ['model'])
  const { data: settings } = useSettings()
  const night = nightQ.data
  const [fs, setFs] = useState<FrameSet | null>(null)
  const [prog, setProg] = useState('')
  const [params, setParams] = useState<GateParams>(DEFAULT_GATE)
  const [loaded, setLoaded] = useState(false)
  const [view, setViewRaw] = useState<View>({ t0: 0, t1: 1 })
  const [display, setDisp] = useState<DisplaySettings>(loadDisplay)
  const [sel, setSel] = useState<Sel | null>(null)
  const [cursor, setCursor] = useState<number | null>(null)
  const [selLabel, setSelLabel] = useState<string | null>(null)
  const [help, setHelp] = useState(false)
  const [playing, setPlaying] = useState('')
  const engine = useMemo(() => new TileEngine(), [])
  useEffect(() => () => engine.dispose(), [engine])
  useEffect(() => saveDisplay(display), [display])
  const lo = night?.startMs ?? 0, hi = night?.endMs ?? 1
  const setView = (v: View) => setViewRaw(clampView(v, lo, hi))

  useEffect(() => { if (settings && !loaded) { setParams({ ...DEFAULT_GATE, ...settings.gate }); setLoaded(true) } }, [settings])
  useEffect(() => { if (night) setViewRaw({ t0: night.startMs, t1: Math.min(night.endMs, night.startMs + 10 * 60e3) }) }, [night?.id])
  useEffect(() => {
    if (!night || !levelsQ.data) return
    let live = true
    setFs(null); setProg('Reading the audio')
    computeFrames(night, levelsQ.data, (p) => live && setProg(p.note ? `${p.note} (${p.done + 1}/${p.total})` : '')).then((f) => { if (live) { setFs(f); setProg('') } }, (e) => live && setProg('Failed: ' + errText(e)))
    return () => { live = false }
  }, [night?.id, night?.updatedAt, levelsQ.data])

  // The gate re-runs after every parameter change. It only needs the latest values, so rapid slider moves are coalesced.
  const [run, setRun] = useState<{ gate: GateResult; ms: number } | null>(null)
  useEffect(() => {
    if (!fs) return
    const id = setTimeout(() => { const t0 = performance.now(); const gate = runGateFast(fs.levels, params); setRun({ gate, ms: performance.now() - t0 }) }, 0)
    return () => clearTimeout(id)
  }, [fs, params])
  const stats = useMemo(() => (run ? gateStats(run.gate.keep) : null), [run])
  const dropped = useMemo(() => (fs && run ? maskRanges(fs, run.gate.keep, 0) : []), [fs, run])
  const player = useMemo(() => (night ? new Player((a, b) => readPcm(night, a, b)) : null), [night?.id, night?.updatedAt])
  useEffect(() => { if (!player) return; const off = player.onChange(() => { if (!player.playing) setPlaying(''); if (player.error) toast(player.error, 'error') }); return () => { off(); player.dispose() } }, [player])

  const set = (p: Partial<GateParams>) => setParams((q) => ({ ...q, ...p }))
  const setNum = (f: Field, v: number) => { if (Number.isFinite(v)) set({ [f.key]: Math.min(f.max, Math.max(f.min, v)) }) }
  const setMode = (mode: GateParams['mode']) => set({ mode, thresholdDb: mode === 'absolute' ? -50 : DEFAULT_GATE.thresholdDb })
  const copy = async () => { try { await navigator.clipboard.writeText(gateText(params)); toast('Copied', 'ok') } catch { toast('Select the text and copy it by hand.') } }
  const save = async () => { try { await store.saveSettings({ gate: params }); toast('Saved as your settings', 'ok') } catch (e) { toast(errText(e), 'error') } }
  const listen = (kind: 'kept' | 'dropped') => {
    if (!fs || !run || !night || !player) return
    if (playing === kind) return player.stop()
    const only: Range[] = maskRanges(fs, run.gate.keep, kind === 'kept' ? 1 : 0)
    if (!only.length) return toast(kind === 'kept' ? 'Nothing would be kept.' : 'Nothing would be dropped.')
    setPlaying(kind)
    player.update({ rate: 1, boostDb: kind === 'dropped' ? 12 : 0, highpassHz: 0, loop: false })
    void player.start({ fromMs: Math.max(view.t0, night.startMs), toMs: night.endMs, only, spans: night.spans })
  }

  // what the gate would lose
  const safety = useMemo(() => {
    if (!fs || !run || !night) return null
    const cum = droppedPrefix(run.gate.keep), classes = settings?.classes ?? []
    const user = (labelsQ.data ?? []).filter((l) => l.source === 'user' && !l.negative)
    const per = new Map<string, { total: number; lost: number; n: number; nLost: number }>()
    for (const l of user) {
      const r = lossIn(fs, cum, l.startMs, l.endMs), e = per.get(l.cls) ?? { total: 0, lost: 0, n: 0, nLost: 0 }
      e.total += r.frames * 100; e.lost += r.dropped * 100; e.n++; if (r.frames && r.dropped / r.frames >= 0.5) e.nLost++
      per.set(l.cls, e)
    }
    let events: Label[] = (labelsQ.data ?? []).filter((l) => l.source === 'model')
    let evSource = 'saved model suggestions'
    return { per, events, evSource, cum, classes }
  }, [fs, run, night, labelsQ.data, settings?.classes])
  const [suggested, setSuggested] = useState<Label[] | null>(null)
  useEffect(() => {
    let live = true
    setSuggested(null)
    if (!anaQ.data || !settings) return
    const model = modelsQ.data?.find((m) => m.id === settings.activeModelId) ?? null
    import('../../ml/suggest').then((m) => m.suggestLabels(anaQ.data!, model, { classes: settings.classes })).then((l) => live && setSuggested(l), () => live && setSuggested(null))
    return () => { live = false }
  }, [anaQ.data, settings?.classes, settings?.activeModelId, modelsQ.data])
  const events = useMemo(() => {
    if (!safety || !fs) return []
    const base = (labelsQ.data ?? []).some((l) => l.source === 'model') ? safety.events : suggested ?? []
    return base.filter((l) => { const r = roleOf(l.cls, classOf(safety.classes, l.cls).name); return r === 'snoring' || r === 'breathing' })
      .map((l) => ({ l, r: lossIn(fs, safety.cum, l.startMs, l.endMs) })).filter((x) => x.r.frames > 0)
  }, [safety, suggested, labelsQ.data, fs])
  const eventsLost = events.filter((x) => x.r.dropped > 0)
  const mostlyLost = events.filter((x) => x.r.dropped / x.r.frames >= 0.5).length

  if (nightQ.error) return <div class="card error">Could not load this night: {errText(nightQ.error)}</div>
  if (!night) return <div class="card muted">Loading night...</div>
  const fl = fields(params.mode)

  return (
    <div class="wb">
      <div class="card row">
        <h2>Silence lab<span class="sub">{fmtDate(night.startMs)} {fmtClock(night.startMs)}, {fmtDur(night.endMs - night.startMs)}</span></h2>
        <a class="btn" href={hrefFor('night', night.id)}>Open in workbench</a>
        <button class="btn" onClick={() => setHelp(true)}>How it works</button>
      </div>
      <div class="note"><b>Cutting audio is irreversible on the phone.</b> The per-second level log (levels.csv) is always kept in full, so pauses between snores stay visible even when audio is dropped. Try values here first, then type them into the phone app.</div>
      {!fs && <div class="card stack"><span class="muted">{prog || 'Preparing...'}</span><ProgressBar p={{ done: 0, total: 0 }} /></div>}
      {fs?.approx && <div class="note">The audio could not be read, so this uses the per-second level log. Results are approximate. Gaps shorter than one second cannot be shown.</div>}
      {fs && run && stats && (
        <>
          <div class="card" aria-live="polite">
            <div class="gate-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))' }}>
              <Stat label="Kept" value={stats.percentKept.toFixed(1) + '%'} sub={`${fmtDur(stats.keptSeconds * 1000)} of ${fmtDur(stats.totalSeconds * 1000)}`} id="st-kept" />
              <Stat label="Per 8 h night" value={stats.mbPer8h.toFixed(1) + ' MB'} sub="Opus at 22 kbps" id="st-mb" />
              <Stat label="This night" value={stats.mbThisNight.toFixed(1) + ' MB'} sub="if gated like this" id="st-mb-now" />
              <Stat label="Cuts" value={String(stats.cuts)} sub="dropped stretches" id="st-cuts" />
              <Stat label="Longest drop" value={fmtDur(stats.longestDropS * 1000)} sub="in one piece" id="st-long" />
              <Stat label="Gate run" value={run.ms.toFixed(0) + ' ms'} sub={`${(stats.total / 1000).toFixed(0)}k frames`} id="st-ms" />
            </div>
          </div>
          <GatePlot fs={fs} gate={run.gate} params={params} view={view} onView={setView} lo={lo} hi={hi} />
          <Workbench night={night} levels={levelsQ.data ?? []} engine={engine} view={view} setView={setView} lo={lo} hi={hi} labels={labelsQ.data ?? []} classes={settings?.classes ?? []}
            layers={{ ...DEFAULT_LAYERS, scores: 'off' }} display={display} setDisplay={(p) => setDisp((d) => ({ ...d, ...p }))} sel={sel} setSel={setSel} selLabel={selLabel} setSelLabel={setSelLabel}
            cursor={cursor} setCursor={setCursor} tool="pan" getPlayhead={() => (player?.playing ? player.position() : null)} playing={!!playing} follow onEdit={() => undefined} shade={dropped} noLanes />
          <p class="muted small">Red hatching on the spectrogram marks audio that would be dropped. Drag to pan, scroll to zoom.</p>
        </>
      )}
      <div class="card stack">
        <div class="row">
          <h2>Gate settings</h2>
          <select aria-label="Presets" value="" onChange={(e) => { const p = PRESETS[+e.currentTarget.value]; if (p) setParams({ ...p.p }) }}>
            <option value="">Presets...</option>{PRESETS.map((p, i) => <option value={i}>{p.name}</option>)}
          </select>
          <button class="btn" onClick={() => setParams({ ...DEFAULT_GATE })}>Reset</button>
        </div>
        <div class="gate-grid">
          <label class="field">Mode
            <select value={params.mode} onChange={(e) => setMode(e.currentTarget.value as GateParams['mode'])}>
              <option value="relative">relative (dB above the noise floor)</option><option value="absolute">absolute (dBFS)</option>
            </select>
          </label>
          {fl.map((f) => (
            <div class="stack" style={{ gap: '2px' }} key={f.key + params.mode}>
              <label class="field" for={'n-' + f.key}>{f.label}</label>
              <div class="row" style={{ flexWrap: 'nowrap' }}>
                <input type="range" aria-label={f.label + ' slider'} min={f.sMin} max={f.sMax} step={f.step} value={Math.min(f.sMax, Math.max(f.sMin, params[f.key]))} onInput={(e) => setNum(f, +e.currentTarget.value)} />
                <input id={'n-' + f.key} type="number" style={{ width: '84px', flex: 'none' }} min={f.min} max={f.max} step={f.step} value={params[f.key]} onInput={(e) => setNum(f, e.currentTarget.valueAsNumber)} />
              </div>
              <span class="muted small">{f.hint}</span>
            </div>
          ))}
        </div>
      </div>
      <div class="card stack">
        <h2>Listen</h2>
        <div class="row">
          <button class="btn" aria-pressed={playing === 'dropped'} disabled={!fs || !run} onClick={() => listen('dropped')}>{playing === 'dropped' ? 'Stop' : 'Only what would be dropped'}</button>
          <button class="btn" aria-pressed={playing === 'kept'} disabled={!fs || !run} onClick={() => listen('kept')}>{playing === 'kept' ? 'Stop' : 'Only what would be kept'}</button>
          <span class="muted small">Starts at the left edge of the view. The dropped version is boosted by 12 dB.</span>
        </div>
      </div>
      {safety && fs && (
        <div class="card stack">
          <h2>What this would lose</h2>
          <div class="table-wrap">
            <table class="table">
              <thead><tr><th>Your labels</th><th>Labelled</th><th>Lost</th><th>Labels mostly lost</th></tr></thead>
              <tbody>
                {[...safety.per].map(([cls, e]) => (
                  <tr key={cls}><td><span class="swatch" style={{ background: classOf(safety.classes, cls).color }} />{classOf(safety.classes, cls).name}</td>
                    <td>{fmtDur(e.total)}</td><td class={e.lost ? 'error' : ''}>{fmtDur(e.lost)} ({e.total ? Math.round((100 * e.lost) / e.total) : 0}%)</td><td>{e.nLost} of {e.n}</td></tr>
                ))}
                {!safety.per.size && <tr><td colspan={4} class="muted">No labels of yours on this night yet. Tag some in the workbench to see what the gate would cut.</td></tr>}
              </tbody>
            </table>
          </div>
          <p><b>{mostlyLost}</b> of {events.length} snore and breath windows found by the model would be mostly lost; {eventsLost.length} touch a dropped stretch.
            {!events.length && <span class="muted"> {anaQ.data ? 'The model found none to check.' : 'Analyse the night in the workbench to include model detections.'}</span>}</p>
          {eventsLost.length > 0 && (
            <div class="evlist table-wrap"><table class="table"><tbody>
              {eventsLost.slice(0, 80).map(({ l, r }) => (
                <tr key={l.id}><td><a href={hrefFor('night', night.id, { t: l.startMs })}>{fmtClock(l.startMs)}</a></td>
                  <td><span class="swatch" style={{ background: classOf(safety.classes, l.cls).color }} />{classOf(safety.classes, l.cls).name}</td>
                  <td class="error">{Math.round((100 * r.dropped) / r.frames)}% lost</td></tr>
              ))}
            </tbody></table>{eventsLost.length > 80 && <p class="muted small">Showing 80 of {eventsLost.length}.</p>}</div>
          )}
        </div>
      )}
      <div class="card stack">
        <div class="row"><h2>Values for the phone app</h2><button class="btn" onClick={copy}>Copy</button><button class="btn primary" onClick={save}>Save as my settings</button></div>
        <pre class="copybox" aria-label="Gate values">{gateText(params)}</pre>
        <p class="muted small">Open "Silence settings" in the phone app and enter these numbers. The phone reads them when a recording starts. Saving here keeps them in this lab, so Sync can carry them to your other devices.</p>
      </div>
      {help && (
        <Dialog title="How the gate works" onClose={() => setHelp(false)} wide>
          <p>The audio is cut into 100 ms frames, each with a loudness level. In relative mode, the opening threshold is the noise floor (a low percentile of the last few minutes) plus Threshold. Sound that stays above it for at least Minimum sound opens the gate. It closes when the level falls below the threshold by more than Hysteresis.</p>
          <p>Pre-roll and post-roll are added around each sound. Quiet gaps shorter than Shortest gap to cut are kept, so tiny cuts do not chop up the recording.</p>
          <p>This is the same code as the phone, so what you see here is what the phone would do on the same audio.</p>
        </Dialog>
      )}
    </div>
  )
}

function Stat({ label, value, sub, id }: { label: string; value: string; sub: string; id: string }) {
  return <div><div class="muted small">{label}</div><div style={{ fontSize: '1.4rem', fontWeight: 700 }} class="val" id={id}>{value}</div><div class="muted small">{sub}</div></div>
}

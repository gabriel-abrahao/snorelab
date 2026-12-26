import type { ComponentProps } from 'preact'
import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { readPcm } from '../../core/audio'
import { store } from '../../core/store'
import { MAP_NAMES, type FreqScale, type MapName } from '../../dsp/spectrogram'
import { Player, skipTime } from '../../dsp/player'
import { TileEngine } from '../../dsp/tiles'
import type { Analysis, Label, ModelBundle } from '../../types'
import { Dialog, NightPicker, ProgressBar, errText, fmtClock, fmtDate, fmtDur, fmtSpan, toast, trackProgress, useNights, useSettings, useStoreData, clamp } from '../kit'
import { Overview } from '../night/Overview'
import { Workbench } from '../night/Workbench'
import { EventList } from '../night/EventList'
import { History, accepted, apply, classByKey, inRange, neighbour, newLabel, rejected, type Cmd, type Edit } from '../night/labelops'
import { DEFAULT_DISPLAY, loadDisplay, loadLayers, saveDisplay, saveLayers, type DisplaySettings, type Layers, type Scores, type Sel, type Tool } from '../night/model'
import { buildScores, nextUncertain } from '../night/scores'
import { centerOn, clampView, fitRange, panBy, zoomAt, type View } from '../night/viewport'
import type { ViewProps } from '../router'

const HELP: [string, string][] = [
  ['Drag on the spectrogram', 'Select a time range'], ['Shift + click', 'Extend the selection to the pointer'], ['Class key (1-9 ...)', 'Tag the selection, or change the selected label'],
  ['Shift + class key', 'Tag as "not this" (negative)'], ['Click a band or lane bar', 'Select a label; drag its edges to resize, its body to move'],
  ['Delete / Backspace', 'Delete the selected label (Shift: all your labels in the selection)'], ['Enter', 'Accept the model suggestion (or all in the selection)'], ['\\', 'Reject the suggestion as "not this"'],
  ['Ctrl + Z / Ctrl + Y', 'Undo / redo'], [', and .', 'Previous / next label'], ['n and p', 'Next / previous untagged suggestion'], ['u / [ and ]', 'Next / previous uncertain window'],
  ['Space', 'Play or pause; Shift + Space loops the selection'], ['Click while playing', 'Jump to that spot (also on the overview strip)'], ['Wheel, + and -, Up/Down', 'Zoom around the pointer'], ['Shift + wheel, Left/Right', 'Pan (Shift: bigger steps)'],
  ['0, Home, End', 'Whole night, start, end'], ['z', 'Zoom to the selection'], ['Shift + Left/Right', 'Grow the selection from the cursor'], ['Esc', 'Clear the selection'], ['?', 'This help'],
]

const isTyping = (e: KeyboardEvent) => { const t = e.target as HTMLElement | null; return !!t && (/^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName) || t.isContentEditable || !!t.closest('dialog')) }
const keyOf = (e: KeyboardEvent) => (e.code.startsWith('Digit') ? e.code.slice(5) : e.code.startsWith('Key') ? e.code.slice(3).toLowerCase() : e.key)

export function Night({ nightId, timeMs }: ViewProps) {
  if (!nightId) return <NightPicker route="night" title="Open a night in the workbench" />
  return <Workspace key={nightId} nightId={nightId} timeMs={timeMs} />
}

function Workspace({ nightId, timeMs }: { nightId: string; timeMs?: number }) {
  const nightQ = useStoreData(() => store.night(nightId), [nightId], ['night'])
  const levelsQ = useStoreData(() => store.levels(nightId), [nightId], ['night'])
  const labelsQ = useStoreData(() => store.labels(nightId), [nightId], ['label'])
  const modelsQ = useStoreData(() => store.models(), [], ['model'])
  const anaQ = useStoreData<Analysis | undefined>(() => store.analysis(nightId), [nightId], ['night'])
  const { data: settings } = useSettings()
  const { data: nights } = useNights()
  const night = nightQ.data, labels = labelsQ.data ?? []
  const classes = settings?.classes ?? []
  const lo = night?.startMs ?? 0, hi = night?.endMs ?? 1

  const [view, setViewRaw] = useState<View>({ t0: 0, t1: 1 })
  const [sel, setSel] = useState<Sel | null>(null)
  const [selLabel, setSelLabel] = useState<string | null>(null)
  const [cursor, setCursor] = useState<number | null>(null)
  const [tool, setTool] = useState<Tool>(() => (matchMedia('(pointer: coarse)').matches ? 'pan' : 'select'))
  const [display, setDisp] = useState<DisplaySettings>(loadDisplay)
  const [layers, setLayers] = useState<Layers>(loadLayers)
  const [negative, setNegative] = useState(false)
  const [help, setHelp] = useState(false)
  const [follow, setFollow] = useState(true)
  const [playing, setPlaying] = useState(false)
  const [loop, setLoop] = useState(false)
  const [play, setPlay] = useState({ rate: 1, boostDb: 0, highpassHz: 0 })
  const [scores, setScores] = useState<Scores | undefined>()
  const [busy, setBusy] = useState('')
  const hist = useMemo(() => new History(), [nightId])
  const [, bump] = useState(0)
  const engine = useMemo(() => new TileEngine(), [])
  useEffect(() => () => engine.dispose(), [engine])

  const R = useRef({ view, sel, selLabel, cursor, labels, classes, night, negative })
  R.current = { view, sel, selLabel, cursor, labels, classes, night, negative }
  const setView = (v: View) => setViewRaw(clampView(v, lo, hi))
  const setDisplay = (p: Partial<DisplaySettings>) => setDisp((d) => ({ ...d, ...p }))
  useEffect(() => saveDisplay(display), [display])
  useEffect(() => saveLayers(layers), [layers])
  useEffect(() => { if (!night) return; setViewRaw(timeMs ? clampView({ t0: timeMs - 15000, t1: timeMs + 15000 }, lo, hi) : { t0: lo, t1: hi }); if (timeMs) setCursor(timeMs) }, [night?.id, timeMs])

  // playback
  const player = useMemo(() => (night ? new Player((a, b) => readPcm(night, a, b)) : null), [night?.id, night?.updatedAt])
  useEffect(() => {
    if (!player) return
    const off = player.onChange(() => { setPlaying(player.playing); if (player.error) toast(player.error, 'error') })
    return () => { off(); player.dispose() }
  }, [player])
  useEffect(() => { player?.update({ ...play, loop }) }, [player, play, loop])
  const range = (s: Sel | null) => ({ fromMs: s ? Math.min(s.a, s.b) : lo, toMs: s ? Math.max(s.a, s.b) : hi })
  /** Play or pause. Pausing leaves the cursor at the playhead, so the next press carries on from there. */
  const startPlay = (loopSel = false) => {
    const { sel, cursor, view, night } = R.current
    if (!player || !night) return
    if (player.playing) { const at = player.position(); player.stop(); if (at != null) setCursor(at); return }
    const r = range(sel), at = cursor ?? (sel ? r.fromMs : view.t0)
    if (loopSel) setLoop(true)
    player.update({ ...play, loop: loopSel || loop })
    void player.start({ ...r, startMs: at >= r.fromMs && at < r.toMs - 20 ? at : r.fromMs, spans: night.spans })
  }
  /** While playing, jump to t. Inside the selection the selection keeps playing; outside it, the rest of the night does. Returns true if the selection stays. */
  const jump = (t: number): boolean => {
    if (!player?.playing) return false
    const { sel } = R.current, r = range(sel), inside = !!sel && t >= r.fromMs && t < r.toMs
    if (sel && !inside) setSel(null)
    if (!player.seek(t, inside ? r : range(null))) toast('There is no audio after that point.')
    return inside
  }
  const skip = (deltaMs: number) => {
    const { sel, cursor, view, night } = R.current
    if (!player || !night) return
    const r = range(sel), from = (player.playing ? player.position() : cursor) ?? (sel ? r.fromMs : view.t0)
    const t = clamp(skipTime(night.spans, from, deltaMs), r.fromMs, Math.max(r.fromMs, r.toMs - 100))
    setCursor(t)
    if (player.playing) player.seek(t, r)
    else if (t < view.t0 || t > view.t1) setView(centerOn(view, t, lo, hi))
  }
  const toStart = () => { const t = range(R.current.sel).fromMs; setCursor(t); if (player?.playing) player.seek(t, range(R.current.sel)); setView(R.current.sel ? fitRange(R.current.view, t, range(R.current.sel).toMs, lo, hi) : centerOn(R.current.view, t, lo, hi)) }
  const showPlayhead = () => { const t = (player?.playing ? player.position() : null) ?? R.current.cursor; if (t != null) setView(centerOn(R.current.view, t, lo, hi)) }
  const zoomSel = () => { const { sel } = R.current; if (sel) { const r = range(sel), m = (r.toMs - r.fromMs) * 0.1; setView({ t0: r.fromMs - m, t1: r.toMs + m }) } }

  // scores for the heat strip
  const activeModel: ModelBundle | null = modelsQ.data?.find((m) => m.id === settings?.activeModelId) ?? null
  useEffect(() => {
    let live = true
    setScores(undefined)
    if (anaQ.data && settings) buildScores(anaQ.data, activeModel, settings.classes).then((s) => live && setScores(s), (e) => console.warn(e))
    return () => { live = false }
  }, [anaQ.data, activeModel?.id, settings?.classes])

  // ---------- label editing ----------
  const run = async (name: string, items: Edit[]) => {
    if (!items.length) return
    const cmd: Cmd = { name, items }
    try { await apply(cmd, true, store); hist.push(cmd); bump((n) => n + 1) } catch (e) { toast(errText(e), 'error') }
  }
  const byId = (id: string | null) => R.current.labels.find((l) => l.id === id)
  const tag = (cls: string, neg = R.current.negative) => {
    const { sel, selLabel, night } = R.current, cur = byId(selLabel)
    if (cur && (!sel || (sel.a === cur.startMs && sel.b === cur.endMs))) {
      const next = { ...cur, cls, source: 'user' as const, negative: neg || undefined, updatedAt: Date.now() }
      return run('change class', [{ before: cur, after: next }])
    }
    if (sel && night && Math.abs(sel.b - sel.a) >= 20) {
      const l = newLabel(night.id, sel.a, sel.b, cls, neg)
      setSelLabel(l.id); setSel(null)
      return run('tag', [{ after: l }])
    }
    toast('Drag on the spectrogram to select a time range first.')
  }
  const remove = (wide: boolean) => {
    const { sel, selLabel } = R.current, cur = byId(selLabel)
    if (cur) { setSelLabel(null); return run('delete', [{ before: cur }]) }
    if (wide && sel) {
      const a = Math.min(sel.a, sel.b), b = Math.max(sel.a, sel.b)
      return run('delete in selection', inRange(R.current.labels, a, b).filter((l) => l.source === 'user').map((l) => ({ before: l })))
    }
    toast('Click a label first. Shift + Delete removes all your labels in a selection.')
  }
  const pending = (a: number, b: number) => inRange(R.current.labels, a, b).filter((l) => l.source === 'model')
  const decide = (kind: 'accept' | 'reject', scope: 'one' | 'sel' | 'view') => {
    const { sel, selLabel, view } = R.current, cur = byId(selLabel)
    let targets: Label[] = []
    if (scope === 'one' && cur?.source === 'model') targets = [cur]
    else if (scope === 'sel' && sel) targets = pending(Math.min(sel.a, sel.b), Math.max(sel.a, sel.b))
    else if (scope === 'view') targets = pending(view.t0, view.t1).filter((l) => !layers.hidden.includes(l.cls))
    if (!targets.length) return toast('No model suggestions there.')
    return run(`${kind} ${targets.length}`, targets.map((l) => ({ before: l, after: kind === 'accept' ? accepted(l) : rejected(l) })))
  }
  const decideAuto = (kind: 'accept' | 'reject') => (R.current.selLabel && byId(R.current.selLabel)?.source === 'model' ? decide(kind, 'one') : R.current.sel ? decide(kind, 'sel') : decide(kind, 'view'))
  const onEdit = (before: Label, after: Label) => run('edit', [{ before, after: { ...after, source: before.source === 'user' ? 'user' : 'user', updatedAt: Date.now() } }])
  const undo = async () => { const n = await hist.undo(store); n ? toast('Undid ' + n) : toast('Nothing to undo'); bump((x) => x + 1) }
  const redo = async () => { const n = await hist.redo(store); n ? toast('Redid ' + n) : toast('Nothing to redo'); bump((x) => x + 1) }

  // ---------- navigation ----------
  const focusT = () => { const { selLabel, sel, cursor, view } = R.current; return byId(selLabel)?.startMs ?? (sel ? Math.min(sel.a, sel.b) : cursor ?? (view.t0 + view.t1) / 2) }
  const showRange = (a: number, b: number, id: string | null) => {
    setView(fitRange(R.current.view, a, b, lo, hi))
    setCursor(a)
    if (id) { setSelLabel(id); setSel(null) } else { setSelLabel(null); setSel({ a, b }) }
  }
  const stepLabel = (dir: 1 | -1, pred?: (l: Label) => boolean) => {
    const l = neighbour(R.current.labels, focusT(), dir, pred)
    l ? showRange(l.startMs, l.endMs, l.id) : toast(dir > 0 ? 'No later label.' : 'No earlier label.')
  }
  const stepUncertain = (dir: 1 | -1) => {
    if (!anaQ.data) return toast('Analyse the night first to find uncertain windows.')
    const u = nextUncertain(anaQ.data, activeModel, R.current.labels, focusT(), dir)
    u ? showRange(u.a, u.b, null) : toast('No more uncertain windows that way.')
  }
  const zoom = (f: number) => { const c = R.current.cursor, v = R.current.view; setView(zoomAt(v, c != null && c >= v.t0 && c <= v.t1 ? c : (v.t0 + v.t1) / 2, f, lo, hi)) }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e) || e.altKey) return
      const k = keyOf(e), ctrl = e.ctrlKey || e.metaKey, { view, sel } = R.current
      if (ctrl) {
        if (k === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo() } else if (k === 'y') { e.preventDefault(); redo() }
        return
      }
      const cls = classByKey(R.current.classes, k)
      if (cls) { e.preventDefault(); tag(cls.id, e.shiftKey || R.current.negative); return }
      const span = view.t1 - view.t0
      const handled = (() => {
        switch (k) {
          case 'Space': case ' ': startPlay(e.shiftKey); return true
          case 'Escape': setSel(null); setSelLabel(null); player?.stop(); return true
          case 'ArrowLeft': case 'ArrowRight': {
            const d = (k === 'ArrowLeft' ? -1 : 1)
            if (e.shiftKey) { const a = sel ? sel.a : R.current.cursor ?? view.t0; setSel({ a, b: (sel ? sel.b : a) + d * span * 0.05 }); return true }
            setView(panBy(view, d * span * 0.15, lo, hi)); return true
          }
          case 'ArrowUp': case '+': case '=': zoom(0.6); return true
          case 'ArrowDown': case '-': zoom(1 / 0.6); return true
          case '0': setView({ t0: lo, t1: hi }); return true
          case 'Home': setView(centerOn(view, lo, lo, hi)); return true
          case 'End': setView(centerOn(view, hi, lo, hi)); return true
          case 'z': zoomSel(); return true
          case 'Delete': case 'Backspace': remove(e.shiftKey); return true
          case 'Enter': decideAuto('accept'); return true
          case '\\': decideAuto('reject'); return true
          case ',': stepLabel(-1); return true
          case '.': stepLabel(1); return true
          case 'n': stepLabel(1, (l) => l.source === 'model'); return true
          case 'p': stepLabel(-1, (l) => l.source === 'model'); return true
          case 'u': case ']': stepUncertain(1); return true
          case '[': stepUncertain(-1); return true
          case '?': case '/': setHelp(true); return true
        }
        return false
      })()
      if (handled) e.preventDefault()
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [player, play, loop, anaQ.data, activeModel, lo, hi, nightId])

  // ---------- analysis and suggestions ----------
  const analyse = async () => {
    if (!night || !settings) return
    const t = trackProgress('Analysing ' + fmtDate(night.startMs))
    try {
      const ml = await import('../../ml/engine')
      await ml.analyseNight(night, settings.preprocess, t.on)
      t.done('Analysis finished'); anaQ.reload()
    } catch (e) { t.fail(e) }
  }
  const suggest = async () => {
    if (!anaQ.data || !settings) return
    setBusy('Finding events...')
    try {
      const { suggestLabels, replaceSuggestions } = await import('../../ml/suggest')
      const fresh = suggestLabels(anaQ.data, activeModel, { classes: settings.classes, labels: R.current.labels })
      const { put, remove } = replaceSuggestions(R.current.labels.filter((l) => l.source === 'model'), fresh.filter((f) => !R.current.labels.some((l) => l.id === f.id && l.source === 'user')))
      if (put.length) await store.putLabels(put)
      if (remove.length) await store.deleteLabels(remove)
      toast(`${put.length} suggestions`, 'ok')
    } catch (e) { toast(errText(e), 'error') } finally { setBusy('') }
  }

  if (nightQ.error) return <div class="card error">Could not load this night: {errText(nightQ.error)}</div>
  if (!night) return nightQ.data === undefined && !nightQ.error ? <div class="card muted">Loading night...</div> : null
  const nModel = labels.filter((l) => l.source === 'model').length
  const sels = sel ? Math.abs(sel.b - sel.a) : 0
  const otherNights = (nights ?? []).filter((n) => n.id !== nightId)

  return (
    <div class="wb">
      <div class="card row">
        <h2>{fmtDate(night.startMs)} {fmtClock(night.startMs)}<span class="sub">{fmtDur(night.endMs - night.startMs)}, {night.device}</span></h2>
        <span class="badge">{labels.filter((l) => l.source === 'user').length} yours</span>
        <span class="badge">{nModel} suggested</span>
        {!anaQ.data && anaQ.data === undefined && <button class="btn primary" onClick={analyse}>Analyse</button>}
        {anaQ.data && <button class="btn" onClick={suggest} disabled={!!busy}>{nModel ? 'Refresh suggestions' : 'Suggest labels'}</button>}
        <a class="btn" href={'#/silence/' + encodeURIComponent(night.id)}>Silence lab</a>
        {otherNights.length > 0 && (
          <select aria-label="Switch night" value="" onChange={(e) => { if (e.currentTarget.value) location.hash = '#/night/' + encodeURIComponent(e.currentTarget.value) }}>
            <option value="">Other night...</option>
            {otherNights.map((n) => <option key={n.id} value={n.id}>{fmtDate(n.startMs)} {fmtClock(n.startMs)}</option>)}
          </select>
        )}
      </div>
      {!anaQ.data && anaQ.data === undefined && <p class="muted small">No analysis yet. Analyse the night to get model scores and suggestions. You can tag by hand without it.</p>}
      <LiveOverview night={night} levels={levelsQ.data ?? []} labels={labels.filter((l) => layers[l.source] && !layers.hidden.includes(l.cls))} classes={classes} view={view} onView={setView} lo={lo} hi={hi}
        onTap={(t) => { if (player?.playing) { setCursor(t); jump(t) } }} playing={playing} getPlayhead={() => player?.position() ?? null} />
      <div class="toolbar">
        <div class="seg" role="group" aria-label="Pointer tool">
          <button class="btn" aria-pressed={tool === 'select'} onClick={() => setTool('select')}>Select</button>
          <button class="btn" aria-pressed={tool === 'pan'} onClick={() => setTool('pan')}>Pan</button>
        </div>
        <button class="btn" aria-label="Zoom out" onClick={() => zoom(1 / 0.5)}>-</button>
        <button class="btn" aria-label="Zoom in" onClick={() => zoom(0.5)}>+</button>
        <button class="btn" onClick={() => setView({ t0: lo, t1: hi })}>Whole night</button>
        <span class="muted small val grow">{fmtSpan(view.t1 - view.t0)} in view{sels > 0 ? `, selected ${(sels / 1000).toFixed(sels < 10000 ? 2 : 1)} s` : ''}</span>
        <button class="btn" disabled={!hist.canUndo} onClick={undo}>Undo</button>
        <button class="btn" disabled={!hist.canRedo} onClick={redo}>Redo</button>
        <button class="btn" aria-label="Keyboard help" onClick={() => setHelp(true)}>?</button>
      </div>
      <div class="transport" role="group" aria-label="Playback">
        <button class="btn" onClick={toStart} aria-label={sel ? 'Back to the start of the selection' : 'Back to the start of the night'} title="Back to start">|&lt;</button>
        <button class="btn" onClick={() => skip(-10000)} aria-label="Back 10 seconds">-10 s</button>
        <button class="btn primary playbtn" title={sel ? 'Play the selection' : 'Play from the cursor'} onClick={() => startPlay(false)}>{playing ? 'Pause' : 'Play'}</button>
        <button class="btn" onClick={() => skip(10000)} aria-label="Forward 10 seconds">+10 s</button>
        <PlayClock playing={playing} at={() => (playing ? player?.position() : null) ?? cursor ?? (sel ? Math.min(sel.a, sel.b) : view.t0)} onClick={showPlayhead} />
      </div>
      <Workbench night={night} levels={levelsQ.data ?? []} engine={engine} view={view} setView={setView} lo={lo} hi={hi} labels={labels} classes={classes} layers={layers}
        display={display} setDisplay={setDisplay} scores={scores} sel={sel} setSel={setSel} selLabel={selLabel} setSelLabel={setSelLabel} cursor={cursor} setCursor={setCursor}
        tool={tool} getPlayhead={() => (player?.playing ? player.position() : null)} playing={playing} follow={follow} onEdit={onEdit} onTap={jump} />
      <div class="card stack">
        <div class="row">
          <button class="btn" aria-pressed={loop} onClick={() => setLoop(!loop)}>Loop</button>
          <button class="btn" onClick={zoomSel} disabled={!sel}>Zoom to selection</button>
          <button class="btn" onClick={() => setSel(null)} disabled={!sel}>Clear selection</button>
          <label class="field">Speed<select value={play.rate} onChange={(e) => setPlay({ ...play, rate: +e.currentTarget.value })}>{[0.5, 0.75, 1, 1.5, 2, 3, 4].map((r) => <option value={r}>{r}x</option>)}</select></label>
          <label class="field">Boost<select value={play.boostDb} onChange={(e) => setPlay({ ...play, boostDb: +e.currentTarget.value })}>{[0, 6, 12, 18, 24, 30].map((r) => <option value={r}>{r ? '+' + r + ' dB' : 'off'}</option>)}</select></label>
          <label class="field">High-pass<select value={play.highpassHz} onChange={(e) => setPlay({ ...play, highpassHz: +e.currentTarget.value })}>{[0, 60, 100, 200, 400, 800].map((r) => <option value={r}>{r ? r + ' Hz' : 'off'}</option>)}</select></label>
          <label class="check"><input type="checkbox" checked={follow} onChange={(e) => setFollow(e.currentTarget.checked)} />Follow</label>
        </div>
        <div class="row" role="group" aria-label="Tag the selection">
          {classes.map((c) => (
            <button key={c.id} class="chip" onClick={() => tag(c.id)} title={`Tag as ${c.name}${c.key ? ' (key ' + c.key + ')' : ''}`}>
              <i style={{ background: c.color }} />{c.name}{c.key && <kbd>{c.key}</kbd>}
            </button>
          ))}
          <button class="chip" aria-pressed={negative} onClick={() => setNegative(!negative)} title="Tags become 'not this'. Shift + class key does the same once.">Not this</button>
        </div>
        <div class="row">
          <button class="btn danger" onClick={() => remove(false)} disabled={!selLabel}>Delete label</button>
          <button class="btn" onClick={() => decideAuto('accept')} disabled={!nModel}>Accept {sel ? 'in selection' : selLabel ? 'suggestion' : 'all in view'}</button>
          <button class="btn" onClick={() => decideAuto('reject')} disabled={!nModel}>Reject {sel ? 'in selection' : selLabel ? 'suggestion' : 'all in view'}</button>
          <button class="btn" onClick={() => stepLabel(-1)}>Previous event</button>
          <button class="btn" onClick={() => stepLabel(1)}>Next event</button>
          <button class="btn" onClick={() => stepLabel(1, (l) => l.source === 'model')} disabled={!nModel}>Next untagged</button>
          <button class="btn" onClick={() => stepUncertain(1)} disabled={!anaQ.data}>Next uncertain</button>
        </div>
      </div>
      <Controls display={display} setDisplay={setDisplay} layers={layers} setLayers={setLayers} classes={classes} hasScores={!!scores} />
      <EventList labels={labels} classes={classes} layers={layers} view={view} selLabel={selLabel} analysis={anaQ.data} model={activeModel}
        onPick={(l) => showRange(l.startMs, l.endMs, l.id)} onTime={(t) => showRange(t, t + 975, null)} />
      {busy && <div class="card"><ProgressBar p={{ done: 0, total: 0 }} /> {busy}</div>}
      {help && (
        <Dialog title="Keyboard and touch" onClose={() => setHelp(false)} wide>
          <div class="help-grid">{HELP.map(([k, d]) => <><kbd>{k}</kbd><span>{d}</span></>)}</div>
          <p class="muted small">On touch screens, switch between Pan and Select. Two fingers always pinch to zoom and pan. While audio plays, tap anywhere to jump there. If you pan away from the playhead the view stays put; tap the clock to go back to it.</p>
        </Dialog>
      )}
    </div>
  )
}

/** Re-renders its caller four times a second while playing. */
function useTick(on: boolean) {
  const [, tick] = useState(0)
  useEffect(() => { if (!on) return; const id = setInterval(() => tick((n) => n + 1), 250); return () => clearInterval(id) }, [on])
}
function LiveOverview({ playing, getPlayhead, ...p }: ComponentProps<typeof Overview> & { playing: boolean; getPlayhead(): number | null }) {
  useTick(playing)
  return <Overview {...p} playhead={playing ? getPlayhead() : null} />
}
function PlayClock({ playing, at, onClick }: { playing: boolean; at(): number; onClick(): void }) {
  useTick(playing)
  return <button class="btn mono" onClick={onClick} title="Show this moment in the spectrogram" aria-label="Show the playback position">{fmtClock(at())}</button>
}

function Controls(p: { display: DisplaySettings; setDisplay(d: Partial<DisplaySettings>): void; layers: Layers; setLayers(l: Layers): void; classes: { id: string; name: string; color: string }[]; hasScores: boolean }) {
  const d = p.display, L = p.layers
  const num = (v: string, a: number, b: number) => clamp(Number(v) || 0, a, b)
  return (
    <details class="card">
      <summary><b>Display and layers</b></summary>
      <div class="controls" style={{ marginTop: '10px' }}>
        <label class="field">Frequency scale<select value={d.scale} onChange={(e) => p.setDisplay({ scale: e.currentTarget.value as FreqScale })}><option value="linear">Linear</option><option value="mel">Mel</option><option value="log">Log</option></select></label>
        <label class="field">FFT size<select value={d.fft} onChange={(e) => p.setDisplay({ fft: +e.currentTarget.value })}>{[256, 512, 1024, 2048].map((n) => <option value={n}>{n}</option>)}</select></label>
        <label class="field">Window overlap<select value={d.overlap} onChange={(e) => p.setDisplay({ overlap: +e.currentTarget.value })}>{[0.5, 0.75, 0.875, 0.9375].map((n) => <option value={n}>{n * 100}%</option>)}</select></label>
        <label class="field">Colour map<select value={d.map} onChange={(e) => p.setDisplay({ map: e.currentTarget.value as MapName })}>{MAP_NAMES.map((n) => <option value={n}>{n === 'grey' ? 'Greyscale' : n[0].toUpperCase() + n.slice(1)}</option>)}</select></label>
        <label class="field">Min frequency (Hz)<input type="number" min={0} max={7900} step={50} value={d.fMin} onChange={(e) => p.setDisplay({ fMin: num(e.currentTarget.value, 0, d.fMax - 200) })} /></label>
        <label class="field">Max frequency (Hz)<input type="number" min={300} max={8000} step={100} value={d.fMax} onChange={(e) => p.setDisplay({ fMax: num(e.currentTarget.value, d.fMin + 200, 8000) })} /></label>
        <label class="field">Gain {d.gainDb} dB<input type="range" min={-30} max={40} value={d.gainDb} onInput={(e) => p.setDisplay({ gainDb: +e.currentTarget.value })} /></label>
        <label class="field">Floor {d.floorDb} dB<input type="range" min={-120} max={-10} value={d.floorDb} disabled={d.auto} onInput={(e) => p.setDisplay({ floorDb: +e.currentTarget.value })} /></label>
        <label class="field">Ceiling {d.ceilDb} dB<input type="range" min={-100} max={10} value={d.ceilDb} disabled={d.auto} onInput={(e) => p.setDisplay({ ceilDb: +e.currentTarget.value })} /></label>
        <label class="check"><input type="checkbox" checked={d.auto} onChange={(e) => p.setDisplay({ auto: e.currentTarget.checked })} />Auto-contrast</label>
        <label class="field">Height<select value={d.height} onChange={(e) => p.setDisplay({ height: +e.currentTarget.value })}><option value={0}>Auto</option><option value={220}>Small</option><option value={340}>Medium</option><option value={480}>Tall</option></select></label>
      </div>
      <h3 style={{ margin: '14px 0 6px' }}>Labels</h3>
      <div class="row">
        {(['user', 'model', 'rule'] as const).map((s) => <label class="check"><input type="checkbox" checked={L[s]} onChange={(e) => p.setLayers({ ...L, [s]: e.currentTarget.checked })} />{{ user: 'Yours (solid)', model: 'Model (hatched)', rule: 'Rules (dashed)' }[s]}</label>)}
        <label class="field">Opacity<input type="range" min={0.2} max={1} step={0.05} value={L.opacity} onInput={(e) => p.setLayers({ ...L, opacity: +e.currentTarget.value })} /></label>
        <label class="field">Scores<select value={L.scores} onChange={(e) => p.setLayers({ ...L, scores: e.currentTarget.value as Layers['scores'] })}><option value="heat">Heat strip</option><option value="lines">Lines</option><option value="off">Off</option></select></label>
      </div>
      <div class="row" style={{ marginTop: '6px' }}>
        {p.classes.map((c) => { const on = !L.hidden.includes(c.id); return <button class="chip" aria-pressed={on} onClick={() => p.setLayers({ ...L, hidden: on ? [...L.hidden, c.id] : L.hidden.filter((x) => x !== c.id) })}><i style={{ background: c.color }} />{c.name}</button> })}
      </div>
      <p class="muted small">{p.hasScores ? '' : 'Scores appear after the night is analysed. '}Defaults: <button class="btn sm" onClick={() => p.setDisplay({ ...DEFAULT_DISPLAY })}>Reset display</button></p>
    </details>
  )
}

import { useRef, useState } from 'preact/hooks'
import { store } from '../../core/store'
import { trainModel } from '../../ml/engine'
import { exportBundle, importBundle } from '../../ml/head'
import { Confirm, Details, day, num, saveText, useLive } from '../../ml/ui-common'
import type { Label, Metrics, ModelBundle, Progress } from '../../types'
import type { ViewProps } from '../router'

const fileName = (m: ModelBundle) => `snorelab-model-${m.name.replace(/[^\w.-]+/g, '_')}-${m.id.slice(0, 8)}.json`

function MetricsTable({ metrics, split }: { metrics: Metrics[]; split: ModelBundle['split'] }) {
  return (
    <div style={{ overflowX: 'auto' }}>
      {split === 'by-time' && <p class="error" role="note">Optimistic: there was one labelled night, so validation windows come from the same night as training, only from other time blocks. Label a second night for an honest score.</p>}
      {split === 'none' && <p class="error" role="note">Not validated: too little data to hold anything back. These numbers describe the training data.</p>}
      <table class="table">
        <thead><tr><th>Class</th><th>Positives</th><th>Negatives</th><th>Precision</th><th>Recall</th><th>F1</th><th>Avg. precision</th></tr></thead>
        <tbody>
          {metrics.map(m => (
            <tr key={m.cls}><td>{m.cls}</td><td>{m.positives}</td><td>{m.negatives}</td><td>{num(m.precision)}</td><td>{num(m.recall)}</td><td>{num(m.f1)}</td><td>{num(m.averagePrecision)}</td></tr>
          ))}
        </tbody>
      </table>
      <p class="muted">n/a means the validation data had no positives or no negatives for that class.</p>
    </div>
  )
}

function ModelRow({ m, active, onError }: { m: ModelBundle; active: boolean; onError: (e: string) => void }) {
  const [name, setName] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const rename = async () => { if (name && name.trim()) await store.putModel({ ...m, name: name.trim(), updatedAt: Date.now() }); setName(null) }
  const run = (f: () => Promise<unknown> | void) => async () => { try { await f() } catch (e) { onError((e as Error).message) } }
  return (
    <div class="card stack">
      <div class="row" style={{ flexWrap: 'wrap', gap: 8 }}>
        {name === null
          ? <strong class="grow" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{m.name}</strong>
          : <input class="grow" style={{ minHeight: 40, minWidth: 0 }} aria-label="Model name" value={name} onInput={e => setName((e.target as HTMLInputElement).value)} onKeyDown={e => { if (e.key === 'Enter') rename() }} />}
        {active && <span class="badge">Active</span>}
        <span class="badge">{m.split === 'by-night' ? 'Validated by night' : m.split === 'by-time' ? 'Optimistic score' : 'Not validated'}</span>
      </div>
      <div class="muted">{m.classes.join(', ')} · {day(m.createdAt)} · {m.trainNights.length} training night{m.trainNights.length === 1 ? '' : 's'} · id {m.id.slice(0, 8)}</div>
      <div class="toolbar" style={{ flexWrap: 'wrap', gap: 8 }}>
        {!active && <button class="btn primary" onClick={run(() => store.saveSettings({ activeModelId: m.id }))}>Use this model</button>}
        {active && <button class="btn" onClick={run(() => store.saveSettings({ activeModelId: null }))}>Stop using</button>}
        {name === null ? <button class="btn" onClick={() => setName(m.name)}>Rename</button> : <><button class="btn primary" onClick={rename}>Save name</button><button class="btn" onClick={() => setName(null)}>Cancel</button></>}
        <button class="btn" onClick={() => setOpen(!open)} aria-expanded={open}>{open ? 'Hide scores' : 'Scores'}</button>
        <button class="btn" onClick={run(() => saveText(fileName(m), exportBundle(m)))}>Export</button>
        <Confirm label="Delete" ask="Tap again to delete" onYes={run(async () => { if (active) await store.saveSettings({ activeModelId: null }); await store.deleteModel(m.id) })} />
      </div>
      {open && <MetricsTable metrics={m.metrics} split={m.split} />}
    </div>
  )
}

export function Train(_props: ViewProps) {
  const { data, error: loadError } = useLive(async () => {
    const [nights, labels, models, settings] = await Promise.all([store.nights(), store.labels(), store.models(), store.settings()])
    return { nights, labels: labels.filter(l => l.source === 'user'), models, settings }
  })
  const [picked, setPicked] = useState<Set<string> | null>(null)
  const [name, setName] = useState('')
  const [epochs, setEpochs] = useState(40)
  const [lr, setLr] = useState(0.005)
  const [l2, setL2] = useState(0.001)
  const [valMode, setValMode] = useState<'auto' | 'manual'>('auto')
  const [valNights, setValNights] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [prog, setProg] = useState<Progress | null>(null)
  const [err, setErr] = useState('')
  const [last, setLast] = useState<ModelBundle | null>(null)
  const abort = useRef<AbortController | null>(null)
  const fileIn = useRef<HTMLInputElement>(null)

  if (!data) return <div class="stack">{loadError ? <p class="error">{loadError}</p> : <p class="muted">Loading</p>}</div>
  const { nights, labels, models, settings } = data
  const classes = settings.classes
  const count = (nightId: string, cls: string, neg: boolean) => labels.filter((l: Label) => l.nightId === nightId && l.cls === cls && !!l.negative === neg && !l.deleted)
  const total = (cls: string) => labels.filter(l => l.cls === cls && !l.negative && !l.deleted).length
  const sel = picked ?? new Set(classes.filter(c => total(c.id) > 0).map(c => c.id))
  const labelled = nights.filter(n => labels.some(l => l.nightId === n.id))
  const toggle = <T,>(s: Set<T>, v: T) => { const x = new Set(s); x.has(v) ? x.delete(v) : x.add(v); return x }

  const start = async () => {
    setErr(''); setLast(null)
    if (!sel.size) return setErr('Pick at least one class.')
    const ctl = new AbortController(); abort.current = ctl
    setBusy(true); setProg({ done: 0, total: 1, note: 'Starting' })
    try {
      const m = await trainModel(labelled, labels, {
        name: name.trim() || `Model ${new Date().toLocaleDateString()}`, classes: [...sel], epochs, learningRate: lr, l2,
        valNights: valMode === 'auto' ? 'auto' : [...valNights],
      }, setProg, ctl.signal)
      await store.putModel(m)
      setLast(m)
    } catch (e) { if ((e as Error).name !== 'AbortError') setErr((e as Error).message); else setErr('Training cancelled.') }
    finally { setBusy(false); abort.current = null }
  }

  const importFile = async (f: File | undefined) => {
    if (!f) return
    try { const m = await importBundle(await f.text()); await store.putModel(m); setErr('') } catch (e) { setErr((e as Error).message) }
    if (fileIn.current) fileIn.current.value = ''
  }
  const num_ = (set: (n: number) => void) => (e: Event) => { const v = Number((e.target as HTMLInputElement).value); if (Number.isFinite(v)) set(v) }

  return (
    <div class="stack">
      <h2 style={{ margin: 0 }}>Train</h2>
      <p class="muted" style={{ margin: 0 }}>Learns from the labels you made yourself. Windows inside a label count as that class. Windows inside labels of other classes count as "not this class". Time you did not label is ignored.</p>

      <section class="card stack" aria-labelledby="t-labels">
        <h3 id="t-labels" style={{ margin: 0 }}>Your labels</h3>
        {!labelled.length ? <p class="muted">No labels yet. Tag some sounds in the Night view first.</p> : (
          <div style={{ overflowX: 'auto' }}>
            <table class="table">
              <thead><tr><th>Night</th>{classes.map(c => <th key={c.id}><span style={{ color: c.color }} aria-hidden="true">● </span>{c.name}</th>)}</tr></thead>
              <tbody>
                {labelled.map(n => (
                  <tr key={n.id}><td>{day(n.startMs)}</td>{classes.map(c => { const p = count(n.id, c.id, false).length, ng = count(n.id, c.id, true).length; return <td key={c.id}>{p || ng ? `${p}${ng ? ` (−${ng})` : ''}` : ''}</td> })}</tr>
                ))}
                <tr><th>All</th>{classes.map(c => <th key={c.id}>{total(c.id) || ''}</th>)}</tr>
              </tbody>
            </table>
            <p class="muted">Numbers are labels. A number in brackets counts "not this class" labels.</p>
          </div>
        )}
      </section>

      <section class="card stack" aria-labelledby="t-opts">
        <h3 id="t-opts" style={{ margin: 0 }}>New model</h3>
        <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
          <legend>Classes to learn</legend>
          <div class="row" style={{ flexWrap: 'wrap', gap: 8 }}>
            {classes.map(c => (
              <label key={c.id} class="chip" style={{ minHeight: 40, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <input type="checkbox" checked={sel.has(c.id)} disabled={busy} onChange={() => setPicked(toggle(sel, c.id))} /> {c.name} <span class="muted" style={{ marginLeft: 4 }}>{total(c.id)}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <label class="stack" style={{ gap: 4 }}>Name<input style={{ minHeight: 40 }} value={name} placeholder="For example: my snoring v1" disabled={busy} onInput={e => setName((e.target as HTMLInputElement).value)} /></label>
        <Details summary="Options">
          <div class="stack" style={{ paddingTop: 8 }}>
            <label class="stack" style={{ gap: 4 }}>Passes over the data (epochs)<input type="number" min="1" max="500" value={epochs} style={{ minHeight: 40 }} onInput={num_(setEpochs)} /></label>
            <label class="stack" style={{ gap: 4 }}>Learning rate<input type="number" step="0.001" min="0.0001" value={lr} style={{ minHeight: 40 }} onInput={num_(setLr)} /></label>
            <label class="stack" style={{ gap: 4 }}>Regularisation (L2)<input type="number" step="0.001" min="0" value={l2} style={{ minHeight: 40 }} onInput={num_(setL2)} /></label>
            <label class="stack" style={{ gap: 4 }}>Held-back nights for checking
              <select value={valMode} style={{ minHeight: 40 }} onChange={e => setValMode((e.target as HTMLSelectElement).value as 'auto' | 'manual')}>
                <option value="auto">Automatic (a quarter of the labelled nights, or time blocks if there is one night)</option>
                <option value="manual">I choose</option>
              </select>
            </label>
            {valMode === 'manual' && labelled.map(n => (
              <label key={n.id} style={{ minHeight: 40, display: 'flex', alignItems: 'center', gap: 6 }}><input type="checkbox" checked={valNights.has(n.id)} onChange={() => setValNights(toggle(valNights, n.id))} /> {day(n.startMs)}</label>
            ))}
          </div>
        </Details>
        <div class="toolbar" style={{ flexWrap: 'wrap', gap: 8 }}>
          <button class="btn primary" disabled={busy || !labelled.length} onClick={start}>Train</button>
          {busy && <button class="btn" onClick={() => abort.current?.abort()}>Cancel</button>}
        </div>
        {busy && prog && <div><progress class="progress" max={prog.total} value={prog.done} aria-label="Training progress" style={{ width: '100%' }} /><div class="muted" role="status">{prog.note}</div></div>}
        {err && <p class="error" role="alert">{err}</p>}
        {loadError && <p class="error" role="alert">{loadError}</p>}
        {last && <div class="stack"><strong>Done: {last.name}</strong><MetricsTable metrics={last.metrics} split={last.split} /><span class="muted">Saved to your models. Use it below to pre-label nights.</span></div>}
      </section>

      <section class="stack" aria-labelledby="t-models">
        <div class="row" style={{ flexWrap: 'wrap', gap: 8 }}>
          <h3 id="t-models" class="grow" style={{ margin: 0 }}>Models ({models.length})</h3>
          <input ref={fileIn} type="file" accept=".json,application/json" hidden onChange={e => importFile((e.target as HTMLInputElement).files?.[0])} />
          <button class="btn" onClick={() => fileIn.current?.click()}>Import a model file</button>
        </div>
        {!models.length && <p class="muted">No models yet. Without one, the built-in YAMNet scores are used for suggestions.</p>}
        {models.slice().sort((a, b) => b.createdAt - a.createdAt).map(m => <ModelRow key={m.id} m={m} active={settings.activeModelId === m.id} onError={setErr} />)}
        <p class="muted">Model files hold only numbers, no audio.</p>
      </section>
    </div>
  )
}

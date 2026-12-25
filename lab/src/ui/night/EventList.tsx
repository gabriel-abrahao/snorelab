import { useMemo, useState } from 'preact/hooks'
import type { Analysis, Label, LabelClass, ModelBundle } from '../../types'
import { uncertainty } from '../../ml/suggest'
import { fmtClock } from '../kit'
import { byStart } from './labelops'
import { classOf, sourceName, visible, type Layers } from './model'
import type { View } from './viewport'

interface Props { labels: Label[]; classes: LabelClass[]; layers: Layers; view: View; selLabel: string | null; analysis?: Analysis; model: ModelBundle | null; onPick(l: Label): void; onTime(t: number): void }
const LIMIT = 150

export function EventList({ labels, classes, layers, view, selLabel, analysis, model, onPick, onTime }: Props) {
  const [mode, setMode] = useState<'view' | 'all' | 'uncertain'>('view')
  const unc = useMemo(() => (mode === 'uncertain' && analysis ? uncertainty(analysis, model, { labels, limit: 60 }) : []), [mode, analysis, model, labels])
  const rows = useMemo(() => {
    const all = visible(labels, layers).sort(byStart)
    return mode === 'view' ? all.filter((l) => l.endMs > view.t0 && l.startMs < view.t1) : all
  }, [labels, layers, mode, view.t0, view.t1])
  return (
    <details class="card" open>
      <summary><b>Events</b> <span class="muted small">{mode === 'uncertain' ? unc.length : rows.length}</span></summary>
      <div class="row" style={{ margin: '8px 0' }}>
        <div class="seg" role="group" aria-label="List">
          <button class="btn" aria-pressed={mode === 'view'} onClick={() => setMode('view')}>In view</button>
          <button class="btn" aria-pressed={mode === 'all'} onClick={() => setMode('all')}>All</button>
          <button class="btn" aria-pressed={mode === 'uncertain'} onClick={() => setMode('uncertain')} disabled={!analysis}>Most uncertain</button>
        </div>
      </div>
      <div class="evlist table-wrap">
        <table class="table">
          <tbody>
            {mode !== 'uncertain' && rows.slice(0, LIMIT).map((l) => {
              const c = classOf(classes, l.cls)
              return (
                <tr key={l.id} class={l.id === selLabel ? 'sel' : ''}>
                  <td><button class="btn sm" onClick={() => onPick(l)} aria-label={`Go to ${c.name} at ${fmtClock(l.startMs)}`}>{fmtClock(l.startMs)}</button></td>
                  <td><span class="swatch" style={{ background: c.color }} />{l.negative ? 'not ' : ''}{c.name}</td>
                  <td class="muted">{((l.endMs - l.startMs) / 1000).toFixed(1)} s</td>
                  <td><span class={'badge' + (l.source === 'model' ? '' : l.source === 'user' ? ' ok' : ' danger')}>{sourceName[l.source]}</span>{l.score != null && <span class="muted small"> {Math.round(l.score * 100)}%</span>}</td>
                </tr>
              )
            })}
            {mode === 'uncertain' && unc.map((u) => (
              <tr key={u.index}>
                <td><button class="btn sm" onClick={() => onTime(u.startMs)}>{fmtClock(u.startMs)}</button></td>
                <td class="muted" colSpan={2}>Uncertainty {Math.round(u.u * 100)}%</td><td />
              </tr>
            ))}
          </tbody>
        </table>
        {mode !== 'uncertain' && rows.length > LIMIT && <p class="muted small">Showing the first {LIMIT} of {rows.length}. Zoom in to see the rest.</p>}
        {mode !== 'uncertain' && !rows.length && <p class="muted">No labels here yet.</p>}
      </div>
    </details>
  )
}

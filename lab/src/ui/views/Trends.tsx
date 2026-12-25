import { useEffect, useRef, useState } from 'preact/hooks'
import { store } from '../../core/store'
import { summariseNight, type NightSummary } from '../../ml/trends'
import { BarChart, Details, day, db, num, pct, useLive } from '../../ml/ui-common'
import type { Night } from '../../types'
import { go, type ViewProps } from '../router'

const short = (ms: number) => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'numeric' })

function Note({ n }: { n: Night }) {
  const [text, setText] = useState(n.note)
  const [saved, setSaved] = useState(true)
  const t = useRef(0)
  useEffect(() => { setText(n.note); setSaved(true) }, [n.id, n.note])
  const save = async (v: string) => { await store.saveNight({ ...n, note: v, updatedAt: Date.now() }); setSaved(true) }
  return (
    <label class="stack" style={{ gap: 2 }}>
      <span class="muted">{day(n.startMs)}{!saved ? ' (saving)' : ''}</span>
      <textarea rows={2} style={{ width: '100%', boxSizing: 'border-box', font: 'inherit' }} value={text} placeholder="For example: slept on back, had a cold, new pillow"
        onInput={e => { const v = (e.target as HTMLTextAreaElement).value; setText(v); setSaved(false); clearTimeout(t.current); t.current = window.setTimeout(() => save(v), 600) }}
        onBlur={() => { if (!saved) { clearTimeout(t.current); save(text) } }} />
    </label>
  )
}

export function Trends(_props: ViewProps) {
  const { data: nights, error } = useLive(() => store.nights())
  const [rows, setRows] = useState<Map<string, NightSummary | null>>(new Map())
  const [prog, setProg] = useState({ done: 0, total: 0 })
  const key = nights?.map(n => `${n.id}:${n.updatedAt}`).join(',') ?? ''

  useEffect(() => {
    if (!nights) return
    let dead = false
    ;(async () => {
      setProg({ done: 0, total: nights.length })
      const m = new Map<string, NightSummary | null>()
      for (let i = 0; i < nights.length && !dead; i++) {
        try { m.set(nights[i].id, await summariseNight(nights[i])) } catch { m.set(nights[i].id, null) }
        setRows(new Map(m)); setProg({ done: i + 1, total: nights.length })
      }
    })()
    return () => { dead = true }
  }, [key])

  if (!nights) return <div class="stack">{error ? <p class="error">{error}</p> : <p class="muted">Loading</p>}</div>
  const list = nights.map(n => rows.get(n.id)).filter((s): s is NightSummary => !!s).sort((a, b) => a.startMs - b.startMs)
  const pending = prog.done < prog.total
  const pick = (i: number) => go(`screening/${encodeURIComponent(list[i].nightId)}`)

  return (
    <div class="stack">
      <h2 style={{ margin: 0 }}>Trends</h2>
      <p class="muted" style={{ margin: 0 }}>One point per analysed night. These are audio-only hints and not a diagnosis. Loudness is in dBFS of this phone's microphone, so compare nights recorded with the same phone in the same place. Tap a bar to open that night.</p>
      {pending && <div><progress class="progress" max={prog.total} value={prog.done} aria-label="Summarising nights" style={{ width: '100%' }} /><div class="muted" role="status">Summarising night {prog.done + 1} of {prog.total}</div></div>}
      {!nights.length && <p class="muted">No nights yet.</p>}
      {nights.length > 0 && !pending && !list.length && <p>No night has been analysed yet. Open Screening and analyse a night.</p>}
      {list.length > 0 && (
        <div class="stack">
          <div class="card"><BarChart title="Snoring minutes per night" unit="min" data={list.map(s => ({ label: short(s.startMs), value: s.snoringMin }))} onPick={pick} /></div>
          <div class="card"><BarChart title="Candidate pauses per recorded hour" unit="per hour" data={list.map(s => ({ label: short(s.startMs), value: s.candidatesPerHour }))} onPick={pick} /></div>
          <div class="card"><BarChart title="Median loudness (dB above -100 dBFS)" unit="dB" data={list.map(s => ({ label: short(s.startMs), value: s.medianDb == null ? null : s.medianDb + 100 }))} onPick={pick} /></div>
          <Details summary="Show as a table">
            <div style={{ overflowX: 'auto' }}>
              <table class="table">
                <thead><tr><th>Night</th><th>Audio</th><th>Snoring</th><th>Share</th><th>Pauses per hour</th><th>Loudness</th><th>Breaths/min</th></tr></thead>
                <tbody>
                  {list.map(s => (
                    <tr key={s.nightId}>
                      <td><a href={`#/screening/${encodeURIComponent(s.nightId)}`}>{day(s.startMs)}</a></td><td>{num(s.audioH, 1)} h</td><td>{Math.round(s.snoringMin)} min</td><td>{pct(s.snoringShare)}</td>
                      <td>{num(s.candidatesPerHour, 1)}</td><td>{db(s.medianDb)}</td><td>{s.breathingRate == null ? 'n/a' : s.breathingRate.toFixed(0)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Details>
        </div>
      )}
      {nights.length > 0 && (
        <section class="card stack" aria-labelledby="tr-notes">
          <h3 id="tr-notes" style={{ margin: 0 }}>Notes</h3>
          <p class="muted" style={{ margin: 0 }}>Short notes on what might explain a change: position, alcohol, a cold, a new pillow.</p>
          {nights.map(n => <Note key={n.id} n={n} />)}
        </section>
      )}
    </div>
  )
}

import { useEffect, useRef, useState } from 'preact/hooks'
import { createDemoNight } from '../../core/demo'
import { exportBackup, exportNights, restoreBackup } from '../../core/export'
import { errText, fmtBytes, fmtDateTime, fmtDur } from '../../core/fmt'
import { canPickDirectory, filesFromDrop, importFiles, pickDirectory, type ImportResult } from '../../core/import'
import { hasNative, saveFile } from '../../core/native'
import { store } from '../../core/store'
import type { Night, Progress } from '../../types'
import { go, type ViewProps } from '../router'

interface Row { n: Night; size: number; labels: number; analysed: boolean }
const stamp = () => new Date().toISOString().slice(0, 10)

export function Library(_props: ViewProps) {
  const [rows, setRows] = useState<Row[] | null>(null)
  const [sel, setSel] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState('')
  const [prog, setProg] = useState<Progress | null>(null)
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')
  const [confirmId, setConfirmId] = useState('')
  const [drag, setDrag] = useState(false)
  const [usage, setUsage] = useState<{ used: number; quota: number; persisted: boolean } | null>(null)
  const fileIn = useRef<HTMLInputElement>(null), dirIn = useRef<HTMLInputElement>(null), restoreIn = useRef<HTMLInputElement>(null)

  const load = async () => {
    const [nights, labels, ids] = await Promise.all([store.nights(), store.labels(), store.analysisIds()])
    const count = new Map<string, number>()
    for (const l of labels) count.set(l.nightId, (count.get(l.nightId) ?? 0) + 1)
    setRows(nights.map((n) => ({ n, size: n.files.reduce((a, f) => a + f.size, 0), labels: count.get(n.id) ?? 0, analysed: ids.has(n.id) })))
    setUsage(await store.usage())
  }
  useEffect(() => {
    void load()
    let t: ReturnType<typeof setTimeout>
    const off = store.subscribe(() => { clearTimeout(t); t = setTimeout(() => void load(), 200) })
    return () => { off(); clearTimeout(t) }
  }, [])

  const run = async (label: string, job: () => Promise<string | void>) => {
    if (busy) return
    setBusy(label); setErr(''); setMsg(''); setProg(null)
    try { const m = await job(); if (m) setMsg(m) } catch (e) { setErr(errText(e)) } finally { setBusy(''); setProg(null); void load() }
  }
  const summary = (r: ImportResult) => {
    const bits = [`${r.nights.length} night${r.nights.length === 1 ? '' : 's'}`]
    if (r.labels) bits.push(`${r.labels} label${r.labels === 1 ? '' : 's'}`)
    if (r.models) bits.push(`${r.models} model${r.models === 1 ? '' : 's'}`)
    if (r.settings) bits.push('settings')
    return `Imported ${bits.join(', ')}.` + (r.skipped.length ? ` Skipped ${r.skipped.length}: ${r.skipped.slice(0, 2).join('; ')}` : '')
  }
  const doImport = (files: File[]) => run('Importing', async () => {
    if (!files.length) return 'Nothing to import.'
    return summary(await importFiles(files, store, setProg))
  })

  const toggle = (id: string) => setSel((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n })
  const picked = rows?.filter((r) => sel.has(r.n.id)).map((r) => r.n.id) ?? []

  return (
    <div class="stack"
      onDragOver={(e) => { e.preventDefault(); setDrag(true) }} onDragLeave={() => setDrag(false)}
      onDrop={(e) => { e.preventDefault(); setDrag(false); const p = filesFromDrop(e.dataTransfer!); void p.then(doImport) }}>
      <h2>Library</h2>
      <div class="card stack" style={drag ? { outline: '2px dashed currentColor' } : undefined}>
        <div class="toolbar row" style={{ flexWrap: 'wrap', gap: '.5rem' }}>
          <button class="btn primary" disabled={!!busy} onClick={() => fileIn.current?.click()}>Import zip or audio</button>
          <button class="btn" disabled={!!busy} onClick={() => (canPickDirectory() ? void run('Importing', async () => summary(await importFiles(await pickDirectory(), store, setProg))) : dirIn.current?.click())}>Import folder</button>
          <button class="btn" disabled={!!busy} onClick={() => void run('Creating demo', async () => { await createDemoNight(); return 'Demo night added.' })}>Add demo night</button>
          <a class="btn" href="#/sync">Sync with another device</a>
        </div>
        <span class="muted">Drop a zip, a night folder or audio files here. Recorder zips and lab exports both work. Importing the same night again keeps your labels.</span>
        <input ref={fileIn} type="file" multiple accept=".zip,audio/*,.ogg,.opus,.m4a,.wav,.mp3,.flac" hidden onChange={(e) => { const f = Array.from(e.currentTarget.files ?? []); e.currentTarget.value = ''; void doImport(f) }} />
        <input ref={dirIn} type="file" hidden {...({ webkitdirectory: '', directory: '' } as object)} multiple onChange={(e) => { const f = Array.from(e.currentTarget.files ?? []); e.currentTarget.value = ''; void doImport(f) }} />
        <input ref={restoreIn} type="file" accept=".zip" hidden onChange={(e) => { const f = e.currentTarget.files?.[0]; e.currentTarget.value = ''; if (f) void run('Restoring', async () => summary(await restoreBackup(f, store, setProg))) }} />
        {busy && <div class="stack" role="status"><span>{busy}{prog?.note ? `: ${prog.note}` : ''}...</span><progress class="progress" max={prog?.total || undefined} value={prog?.total ? prog.done : undefined} /></div>}
        {msg && <span role="status">{msg}</span>}
        {err && <span class="error" role="alert">{err}</span>}
      </div>

      {rows === null ? <p class="muted">Loading...</p> : rows.length === 0 ? (
        <div class="card stack"><b>No nights yet</b><span class="muted">Import a night from the recorder app, or add the demo night to try things out.</span></div>
      ) : (
        <ul class="stack" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
          {rows.map(({ n, size, labels, analysed }) => (
            <li key={n.id} class="card stack">
              <div class="row" style={{ flexWrap: 'wrap', gap: '.5rem', alignItems: 'center' }}>
                <input type="checkbox" aria-label={`Select ${n.id}`} checked={sel.has(n.id)} onChange={() => toggle(n.id)} />
                <b class="grow">{fmtDateTime(n.startMs)}</b>
                <span class="badge">{n.origin === 'native' ? 'On this phone' : 'In lab'}</span>
                {analysed ? <span class="chip">Analysed</span> : <span class="chip muted">Not analysed</span>}
              </div>
              <div class="muted">{fmtDur(n.endMs - n.startMs)} · {fmtBytes(size)} · {labels} label{labels === 1 ? '' : 's'}{n.device ? ` · ${n.device}` : ''}</div>
              <NoteField n={n} />
              <div class="row" style={{ flexWrap: 'wrap', gap: '.5rem' }}>
                <button class="btn primary" onClick={() => go('night/' + encodeURIComponent(n.id))}>Open</button>
                <button class="btn" onClick={() => go('silence/' + encodeURIComponent(n.id))}>Silence</button>
                <button class="btn" onClick={() => go('screening/' + encodeURIComponent(n.id))}>Screening</button>
                <span class="grow" />
                {confirmId === n.id ? (
                  <>
                    <span>Delete this night{n.origin === 'native' ? ' from the recorder' : ''} and its labels?</span>
                    <button class="btn danger" onClick={() => { setConfirmId(''); void run('Deleting', async () => { await store.deleteNight(n.id); setSel((s) => { const x = new Set(s); x.delete(n.id); return x }) }) }}>Yes, delete</button>
                    <button class="btn" onClick={() => setConfirmId('')}>Keep</button>
                  </>
                ) : <button class="btn danger" onClick={() => setConfirmId(n.id)}>Delete</button>}
              </div>
            </li>
          ))}
        </ul>
      )}

      <div class="card stack">
        <b>Export and backup</b>
        <div class="row" style={{ flexWrap: 'wrap', gap: '.5rem' }}>
          <button class="btn" disabled={!!busy || !picked.length} onClick={() => void run('Exporting', async () => { await saveFile(`snorelab_nights_${stamp()}.zip`, await exportNights(picked, store, setProg)); return 'Export ready.' })}>Export selected ({picked.length})</button>
          <button class="btn" disabled={!!busy || !rows?.length} onClick={() => setSel(new Set(sel.size ? [] : rows!.map((r) => r.n.id)))}>{sel.size ? 'Select none' : 'Select all'}</button>
          <button class="btn" disabled={!!busy} onClick={() => void run('Backing up', async () => { await saveFile(`snorelab_backup_${stamp()}.zip`, await exportBackup({ nights: true }, store, setProg)); return 'Backup ready.' })}>Full backup</button>
          <button class="btn" disabled={!!busy} onClick={() => void run('Backing up', async () => { await saveFile(`snorelab_labels_${stamp()}.zip`, await exportBackup({ nights: false }, store, setProg)); return 'Backup without audio ready.' })}>Backup without audio</button>
          <button class="btn" disabled={!!busy} onClick={() => restoreIn.current?.click()}>Restore backup</button>
        </div>
        {usage && usage.quota > 0 && <span class="muted">Storage used: {fmtBytes(usage.used)} of {fmtBytes(usage.quota)} available. {usage.persisted ? 'The browser will keep it.' : 'The browser may clear it when space runs low; keep a backup.'}{hasNative() ? ' Nights recorded on this phone stay in the recorder app.' : ''}</span>}
      </div>
    </div>
  )
}

function NoteField({ n }: { n: Night }) {
  const [v, setV] = useState(n.note)
  useEffect(() => setV(n.note), [n.note])
  return (
    <input type="text" aria-label="Note" placeholder="Add a note" value={v} maxLength={500} style={{ width: '100%', boxSizing: 'border-box' }}
      onInput={(e) => setV(e.currentTarget.value)} onBlur={() => { if (v !== n.note) void store.saveNight({ ...n, note: v }) }}
      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }} />
  )
}

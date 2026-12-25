import { useState } from 'preact/hooks'
import { store } from '../core/store'
import type { LabelClass } from '../types'
import { Dialog, InstallButton, errText, getTheme, setTheme, toast, useSettings, type Theme } from './kit'

/** Returns a message when the class list is not usable, else null. */
export function checkClasses(cs: LabelClass[]): string | null {
  const ids = new Set<string>(), keys = new Set<string>()
  for (const c of cs) {
    if (!c.name.trim()) return 'Every class needs a name.'
    if (c.key.length !== 1) return `Class "${c.name}" needs exactly one key.`
    if (keys.has(c.key.toLowerCase())) return `The key "${c.key}" is used twice.`
    if (ids.has(c.id)) return 'Two classes share an id.'
    ids.add(c.id); keys.add(c.key.toLowerCase())
  }
  return null
}
export const classIdFor = (name: string, taken: string[]): string => {
  const base = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'class'
  let id = base, n = 2
  while (taken.includes(id)) id = base + '-' + n++
  return id
}

export function SettingsDialog({ onClose }: { onClose: () => void }) {
  const { data } = useSettings()
  const [edit, setEdit] = useState<LabelClass[] | null>(null)
  const [theme, setT] = useState<Theme>(getTheme())
  const classes = edit ?? data?.classes ?? []
  const update = (i: number, p: Partial<LabelClass>) => setEdit(classes.map((c, j) => (j === i ? { ...c, ...p } : c)))
  const problem = checkClasses(classes)
  const save = async () => {
    try { await store.saveSettings({ classes }); toast('Settings saved', 'ok'); onClose() } catch (e) { toast(errText(e), 'error') }
  }
  return (
    <Dialog title="Settings" onClose={onClose} wide>
      <h3>Label classes</h3>
      <p class="muted">Each class has a name, a colour and a single key for fast tagging.</p>
      {!data && <p class="muted">Loading...</p>}
      <div class="stack">
        {classes.map((c, i) => (
          <div class="row class-row" key={c.id}>
            <input type="color" value={c.color} aria-label={`Colour of ${c.name}`} onInput={(e) => update(i, { color: e.currentTarget.value })} />
            <input class="grow" type="text" value={c.name} aria-label="Class name" maxLength={24} onInput={(e) => update(i, { name: e.currentTarget.value })} />
            <input class="key" type="text" value={c.key} aria-label={`Key for ${c.name}`} maxLength={1} onInput={(e) => update(i, { key: e.currentTarget.value.slice(-1) })} />
            <button class="btn danger" aria-label={`Remove ${c.name}`} onClick={() => setEdit(classes.filter((_, j) => j !== i))}>Remove</button>
          </div>
        ))}
        <div class="row">
          <button class="btn" onClick={() => setEdit([...classes, { id: classIdFor('new class', classes.map((c) => c.id)), name: 'New class', color: '#8e6bd8', key: '' }])}>Add class</button>
        </div>
        {problem && <p class="error">{problem}</p>}
      </div>
      <h3>Appearance</h3>
      <div class="row">
        {(['auto', 'light', 'dark'] as Theme[]).map((t) => (
          <button key={t} class={'btn' + (theme === t ? ' primary' : '')} aria-pressed={theme === t} onClick={() => { setTheme(t); setT(t) }}>{t[0].toUpperCase() + t.slice(1)}</button>
        ))}
        <InstallButton />
      </div>
      <div class="row">
        <button class="btn primary" disabled={!!problem || !data} onClick={save}>Save</button>
        <button class="btn" onClick={onClose}>Cancel</button>
      </div>
    </Dialog>
  )
}

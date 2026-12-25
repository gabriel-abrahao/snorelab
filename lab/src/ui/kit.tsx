import type { ComponentChildren } from 'preact'
import { useEffect, useRef, useState, useErrorBoundary } from 'preact/hooks'
import { store, type SyncChange } from '../core/store'
import type { Night, OnProgress, Progress, Settings } from '../types'
import { hrefFor, type RouteName } from './router'

// ---------- formatting ----------
const p2 = (n: number) => String(n).padStart(2, '0')
/** Local clock time of a unix ms value. */
export function fmtClock(ms: number, decimals = 0): string {
  const d = new Date(ms)
  const s = `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`
  return decimals > 0 ? s + '.' + String(d.getMilliseconds()).padStart(3, '0').slice(0, decimals) : s
}
export function fmtDate(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`
}
export function fmtDur(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60
  return h ? `${h} h ${p2(m)} min` : m ? `${m} min ${p2(r)} s` : `${r} s`
}
/** Duration with milliseconds for short spans. */
export function fmtSpan(ms: number): string {
  return ms < 10000 ? (ms / 1000).toFixed(ms < 1000 ? 3 : 2) + ' s' : fmtDur(ms)
}
export function fmtBytes(b: number): string {
  return b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : b >= 1e6 ? (b / 1e6).toFixed(1) + ' MB' : b >= 1e3 ? (b / 1e3).toFixed(0) + ' kB' : b + ' B'
}
export const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x))
export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

// ---------- toasts and progress ----------
export interface ToastAction { label: string; run(): void }
export interface ToastItem { id: number; text: string; kind: 'info' | 'ok' | 'error'; progress?: Progress; action?: ToastAction }
let toasts: ToastItem[] = []
let nextId = 1
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((f) => f())
const remove = (id: number) => { toasts = toasts.filter((t) => t.id !== id); emit() }
const patch = (id: number, p: Partial<ToastItem>) => { toasts = toasts.map((t) => (t.id === id ? { ...t, ...p } : t)); emit() }

export function toast(text: string, kind: ToastItem['kind'] = 'info', ms = kind === 'error' ? 7000 : 3500, action?: ToastAction): void {
  const id = nextId++
  toasts = [...toasts.slice(-3), { id, text, kind, action }]
  emit()
  setTimeout(() => remove(id), ms)
}

export interface Tracker { on: OnProgress; done(msg?: string): void; fail(e: unknown): void }
/** A progress toast. Pass `on` as the OnProgress callback of any long job. */
export function trackProgress(label: string): Tracker {
  const id = nextId++
  toasts = [...toasts.slice(-3), { id, text: label, kind: 'info', progress: { done: 0, total: 0 } }]
  emit()
  return {
    on: (p) => patch(id, { progress: p, text: p.note ? `${label}: ${p.note}` : label }),
    done: (msg) => { remove(id); if (msg) toast(msg, 'ok') },
    fail: (e) => { remove(id); toast(`${label} failed: ${errText(e)}`, 'error') },
  }
}

export function Toasts() {
  const [, tick] = useState(0)
  useEffect(() => { const f = () => tick((n) => n + 1); listeners.add(f); return () => void listeners.delete(f) }, [])
  return (
    <div class="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} class={'toast ' + t.kind}>
          <span>{t.text}</span>
          {t.action && <button class="btn sm" onClick={() => { t.action!.run(); remove(t.id) }}>{t.action.label}</button>}
          {t.progress && <ProgressBar p={t.progress} />}
        </div>
      ))}
    </div>
  )
}

export function ProgressBar({ p }: { p: Progress }) {
  const frac = p.total > 0 ? clamp(p.done / p.total, 0, 1) : undefined
  return <progress class="progress" max={frac === undefined ? undefined : 1} value={frac} aria-label="Progress" />
}

// ---------- error boundary ----------
export function ErrorBoundary({ children }: { children: ComponentChildren }) {
  const [err, reset] = useErrorBoundary((e) => console.error(e))
  if (!err) return <>{children}</>
  return (
    <div class="card stack error" role="alert">
      <b>Something went wrong in this view.</b>
      <span>{errText(err)}</span>
      <div class="row"><button class="btn" onClick={reset}>Try again</button><a class="btn" href="#/library">Go to library</a></div>
    </div>
  )
}

// ---------- dialog ----------
export function Dialog({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ComponentChildren; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = ref.current
    if (d && !d.open) d.showModal()
    return () => { if (d?.open) d.close() }
  }, [])
  return (
    <dialog ref={ref} class={'dialog' + (wide ? ' wide' : '')} onClose={onClose} onClick={(e) => { if (e.target === ref.current) onClose() }} aria-label={title}>
      <div class="stack">
        <div class="row"><h2 class="grow">{title}</h2><button class="btn" onClick={onClose} aria-label="Close">Close</button></div>
        {children}
      </div>
    </dialog>
  )
}

// ---------- data hooks ----------
/** Loads async data and reloads when the store reports a change of one of `kinds`. */
export function useStoreData<T>(load: () => Promise<T>, deps: unknown[], kinds: SyncChange['kind'][]): { data: T | undefined; error: unknown; reload: () => void } {
  const [state, set] = useState<{ data?: T; error?: unknown }>({})
  const [n, setN] = useState(0)
  useEffect(() => {
    let live = true
    load().then((data) => live && set({ data }), (error) => live && set((s) => ({ ...s, error })))
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, n])
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined
    const off = store.subscribe((c) => { if (kinds.includes(c.kind)) { clearTimeout(t); t = setTimeout(() => setN((x) => x + 1), 50) } })
    return () => { off(); clearTimeout(t) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return { ...state, reload: () => setN((x) => x + 1) } as { data: T | undefined; error: unknown; reload: () => void }
}
export const useSettings = () => useStoreData<Settings>(() => store.settings(), [], ['settings'])
export const useNights = () => useStoreData<Night[]>(() => store.nights(), [], ['night'])

/** Lists nights as links to `route`. Used by views opened without a night id. */
export function NightPicker({ route, title }: { route: RouteName; title?: string }) {
  const { data, error } = useNights()
  if (error) return <div class="card error">Could not load nights: {errText(error)}</div>
  if (!data) return <div class="card muted">Loading nights...</div>
  return (
    <div class="card stack">
      <h2>{title ?? 'Pick a night'}</h2>
      {!data.length && <p class="muted">No nights yet. Import one in the <a href="#/library">library</a>.</p>}
      {data.map((n) => (
        <a key={n.id} class="btn row" href={hrefFor(route, n.id)}>
          <b>{fmtDate(n.startMs)} {fmtClock(n.startMs)}</b><span class="muted grow">{fmtDur(n.endMs - n.startMs)} {n.device}</span>
        </a>
      ))}
    </div>
  )
}

// ---------- PWA install ----------
interface InstallEvent extends Event { prompt(): Promise<void>; userChoice: Promise<{ outcome: string }> }
let installEvent: InstallEvent | null = null
const installListeners = new Set<() => void>()
export function captureInstallPrompt(): void {
  addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvent = e as InstallEvent; installListeners.forEach((f) => f()) })
  addEventListener('appinstalled', () => { installEvent = null; installListeners.forEach((f) => f()) })
}
export function InstallButton() {
  const [, tick] = useState(0)
  useEffect(() => { const f = () => tick((n) => n + 1); installListeners.add(f); return () => void installListeners.delete(f) }, [])
  if (!installEvent) return null
  return <button class="btn primary" onClick={async () => { const e = installEvent; installEvent = null; await e?.prompt(); tick((n) => n + 1) }}>Install app</button>
}

// ---------- theme ----------
export type Theme = 'auto' | 'light' | 'dark'
export const getTheme = (): Theme => { try { return (localStorage.getItem('snorelab.theme') as Theme) || 'auto' } catch { return 'auto' } }
export function setTheme(t: Theme): void {
  try { localStorage.setItem('snorelab.theme', t) } catch { /* ignore */ }
  applyTheme()
}
export function applyTheme(): void {
  const t = getTheme()
  if (t === 'auto') document.documentElement.removeAttribute('data-theme')
  else document.documentElement.setAttribute('data-theme', t)
}

// ---------- small persisted state ----------
export function loadJson<T>(key: string, fallback: T): T {
  try { const s = localStorage.getItem(key); return s ? { ...fallback, ...JSON.parse(s) } : fallback } catch { return fallback }
}
export function saveJson(key: string, v: unknown): void { try { localStorage.setItem(key, JSON.stringify(v)) } catch { /* ignore */ } }

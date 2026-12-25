import { useEffect, useRef, useState } from 'preact/hooks'
import type { ComponentChildren } from 'preact'
import { store } from '../core/store'

/** Loads on mount and again whenever the store reports a change (debounced). */
export function useLive<T>(load: () => Promise<T>, deps: unknown[] = []): { data: T | undefined; error: string; reload: () => void } {
  const [data, setData] = useState<T>()
  const [error, setError] = useState('')
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let dead = false, timer = 0
    const run = () => load().then(d => { if (!dead) { setData(d); setError('') } }, e => { if (!dead) setError(String(e?.message ?? e)) })
    run()
    const off = store.subscribe(() => { clearTimeout(timer); timer = window.setTimeout(run, 150) })
    return () => { dead = true; clearTimeout(timer); off() }
  }, [...deps, tick])
  return { data, error, reload: () => setTick(t => t + 1) }
}

export const pad = (n: number) => String(n).padStart(2, '0')
export const clock = (ms: number, secs = false) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}${secs ? ':' + pad(d.getSeconds()) : ''}` }
export const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })
export function duration(ms: number): string {
  const s = Math.round(ms / 1000)
  if (s < 90) return `${s} s`
  const m = Math.round(s / 60)
  return m < 90 ? `${m} min` : `${Math.floor(m / 60)} h ${pad(m % 60)} min`
}
export const pct = (x: number | null | undefined) => x == null ? 'n/a' : `${Math.round(x * 100)}%`
export const num = (x: number | null | undefined, d = 2) => x == null || !Number.isFinite(x) ? 'n/a' : x.toFixed(d)
export const db = (x: number | null | undefined) => x == null || !Number.isFinite(x) ? 'n/a' : `${x.toFixed(0)} dBFS`

interface Bridge { saveBegin(name: string, mime: string): string; saveChunk(token: string, b64: string): void; saveEnd(token: string): void }
/** Saves a text file: through the Android bridge when present, else a normal browser download. */
export function saveText(name: string, text: string, mime = 'application/json') {
  const native = (window as unknown as { SnoreLabNative?: Bridge }).SnoreLabNative
  if (native) {
    const bytes = new TextEncoder().encode(text), token = native.saveBegin(name, mime)
    for (let i = 0; i < bytes.length; i += 48000) {
      let s = ''
      for (const b of bytes.subarray(i, i + 48000)) s += String.fromCharCode(b)
      native.saveChunk(token, btoa(s))
    }
    native.saveEnd(token)
    return
  }
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([text], { type: mime }))
  a.download = name
  document.body.append(a); a.click(); a.remove()
  setTimeout(() => URL.revokeObjectURL(a.href), 4000)
}

export function Tile({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div class="card" style={{ flex: '1 1 140px', minWidth: 0 }}>
      <div class="muted" style={{ fontSize: '0.8em' }}>{label}</div>
      <div style={{ fontSize: '1.5em', fontWeight: 600, lineHeight: 1.2 }}>{value}</div>
      {hint && <div class="muted" style={{ fontSize: '0.8em' }}>{hint}</div>}
    </div>
  )
}

export interface Point { label: string; value: number | null; mark?: number | null }
/**
 * Small bar chart as inline SVG. `mark` draws a dot per bar on the same scale (use for a second series).
 * Colours come from the page's CSS variables, so light and dark mode follow the theme.
 */
export function BarChart({ title, unit, data, onPick }: { title: string; unit: string; data: Point[]; onPick?: (i: number) => void }) {
  const W = 320, H = 130, L = 34, B = 22, T = 8
  const max = Math.max(1e-9, ...data.map(d => Math.max(d.value ?? 0, d.mark ?? 0)))
  const top = niceMax(max)
  const bw = (W - L - 4) / Math.max(data.length, 1)
  const y = (v: number) => T + (H - T - B) * (1 - v / top)
  const every = Math.ceil(data.length / 7)
  const summary = data.map(d => `${d.label}: ${d.value == null ? 'no data' : d.value.toFixed(1)} ${unit}`).join('; ')
  return (
    <figure style={{ margin: 0 }}>
      <figcaption style={{ fontWeight: 600, marginBottom: 4 }}>{title}</figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${title}. ${summary}`} style={{ width: '100%', maxWidth: '640px', height: 'auto', display: 'block' }}>
        <title>{title}</title>
        {[0, 0.5, 1].map(f => (
          <g key={f}>
            <line x1={L} x2={W} y1={y(top * f)} y2={y(top * f)} stroke="var(--line)" stroke-width="1" />
            <text x={L - 4} y={y(top * f) + 3} text-anchor="end" font-size="9" fill="var(--muted)">{fmt(top * f)}</text>
          </g>
        ))}
        {data.map((d, i) => {
          const x = L + i * bw + bw * 0.15, w = Math.max(bw * 0.7, 1)
          return (
            <g key={i} onClick={onPick ? () => onPick(i) : undefined} style={onPick ? { cursor: 'pointer' } : undefined}>
              <rect x={L + i * bw} y={T} width={bw} height={H - T - B} fill="transparent"><title>{`${d.label}: ${d.value == null ? 'no data' : d.value.toFixed(1)} ${unit}`}</title></rect>
              {d.value != null && <rect x={x} y={y(d.value)} width={w} height={Math.max(y(0) - y(d.value), 0)} rx="2" fill="var(--accent)" />}
              {d.mark != null && <circle cx={x + w / 2} cy={y(d.mark)} r="3.2" fill="var(--fg)" stroke="var(--card)" stroke-width="1" />}
              {i % every === 0 && <text x={x + w / 2} y={H - 7} text-anchor="middle" font-size="9" fill="var(--muted)">{d.label}</text>}
            </g>
          )
        })}
      </svg>
    </figure>
  )
}
const fmt = (v: number) => { const s = v >= 10 ? v.toFixed(0) : v >= 1 ? v.toFixed(1) : v.toFixed(2); return s.includes('.') ? s.replace(/\.?0+$/, '') : s }
function niceMax(v: number): number {
  const p = Math.pow(10, Math.floor(Math.log10(v)))
  for (const m of [1, 2, 2.5, 5, 10]) if (v <= m * p) return m * p
  return 10 * p
}

/** Disclosure that keeps the same data available as a table, for screen readers and copying. */
export function Details({ summary, children }: { summary: string; children: ComponentChildren }) {
  return <details><summary class="muted" style={{ cursor: 'pointer', minHeight: 32 }}>{summary}</summary>{children}</details>
}

/** Two-step button: first tap asks, second tap does it. confirm() is not reliable in WebViews. */
export function Confirm({ label, ask, onYes, cls = 'btn danger' }: { label: string; ask: string; onYes: () => void; cls?: string }) {
  const [on, set] = useState(false)
  const t = useRef(0)
  useEffect(() => () => clearTimeout(t.current), [])
  if (!on) return <button class={cls} onClick={() => { set(true); t.current = window.setTimeout(() => set(false), 5000) }}>{label}</button>
  return <button class={cls} onClick={() => { set(false); onYes() }}>{ask}</button>
}

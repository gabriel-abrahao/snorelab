import type { ComponentType } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { InstallButton, ErrorBoundary, Toasts, errText, toast } from './kit'
import { SettingsDialog } from './SettingsDialog'
import { hrefFor, lastNight, rememberNight, timeOf, useRoute, type RouteName, type ViewProps } from './router'
import { consumeSharedFiles } from './shared'

type Loader = () => Promise<ComponentType<ViewProps>>
const views: Record<RouteName, Loader> = {
  library: () => import('./views/Library').then((m) => m.Library),
  night: () => import('./views/Night').then((m) => m.Night),
  silence: () => import('./views/Silence').then((m) => m.Silence),
  train: () => import('./views/Train').then((m) => m.Train),
  screening: () => import('./views/Screening').then((m) => m.Screening),
  trends: () => import('./views/Trends').then((m) => m.Trends),
  sync: () => import('./views/Sync').then((m) => m.Sync),
}
const NAV: { name: RouteName; label: string; short: string; icon: string; night?: boolean }[] = [
  { name: 'library', label: 'Library', short: 'Library', icon: 'M4 5h16v4H4zM4 11h16v8H4z' },
  { name: 'night', label: 'Night', short: 'Night', icon: 'M3 12h3l2-6 3 12 3-9 2 3h5', night: true },
  { name: 'silence', label: 'Silence lab', short: 'Silence', icon: 'M4 9v6h4l5 4V5L8 9zM16 9l4 6M20 9l-4 6', night: true },
  { name: 'train', label: 'Train', short: 'Train', icon: 'M5 19V9m5 10V5m5 14v-7m5 7V8' },
  { name: 'screening', label: 'Screening', short: 'Screen', icon: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.500-1-8-4-8-9V6z', night: true },
  { name: 'trends', label: 'Trends', short: 'Trends', icon: 'M3 17l6-6 4 4 8-9' },
  { name: 'sync', label: 'Sync', short: 'Sync', icon: 'M7 8h11l-3-3m3 11H7l3 3' },
]

function LazyView({ name, ...props }: { name: RouteName } & ViewProps) {
  const [C, setC] = useState<{ name: RouteName; C: ComponentType<ViewProps> } | null>(null)
  const [err, setErr] = useState<unknown>()
  useEffect(() => {
    let live = true
    setErr(undefined)
    views[name]().then((c) => live && setC({ name, C: c }), (e) => live && setErr(e))
    return () => { live = false }
  }, [name])
  if (err) return <div class="card error">Could not load this view: {errText(err)}</div>
  if (!C || C.name !== name) return <div class="card muted">Loading...</div>
  return <C.C {...props} />
}

/** The sleeping face from the logo. Colours follow the top bar. */
const Face = () => (
  <svg class="face" viewBox="18 30 84 76" aria-hidden="true">
    <clipPath id="face-mouth"><ellipse cx="60" cy="76" rx="25" ry="28" /></clipPath>
    <path d="M22 38Q32 48 42 38M78 38Q88 48 98 38" fill="none" stroke="currentColor" stroke-width="7" stroke-linecap="round" />
    <ellipse cx="60" cy="76" rx="25" ry="28" fill="currentColor" />
    <g clip-path="url(#face-mouth)"><rect x="35" y="48" width="50" height="9" fill="var(--teeth)" /><ellipse cx="60" cy="104" rx="20" ry="16" fill="#e0365a" /></g>
  </svg>
)

export function App() {
  const route = useRoute()
  const [settings, setSettings] = useState(false)
  useEffect(() => {
    if (route.id && (route.name === 'night' || route.name === 'silence' || route.name === 'screening')) rememberNight(route.id)
  }, [route.id, route.name])
  useEffect(() => {
    if (!route.valid) toast('That address is not a page here. Showing the library.')
  }, [route.valid])
  useEffect(() => {
    if (route.name === 'library' && route.query.shared) consumeSharedFiles().catch((e) => toast(errText(e), 'error'))
  }, [route.name, route.query.shared])
  const ln = lastNight()
  return (
    <div class="shell">
      <header class="topbar">
        <a class="brand" href="#/library"><Face /><span>open<b>Snorelab</b></span></a>
        <nav class="nav" aria-label="Main">
          {NAV.map((n) => (
            <a key={n.name} href={hrefFor(n.name, n.night ? (route.name === n.name ? route.id : ln) : undefined)} class={route.name === n.name ? 'active' : ''} aria-current={route.name === n.name ? 'page' : undefined}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d={n.icon} /></svg>
              <span class="long">{n.label}</span><span class="short">{n.short}</span>
            </a>
          ))}
        </nav>
        <div class="row tools"><InstallButton /><button class="btn" onClick={() => setSettings(true)}>Settings</button></div>
      </header>
      <main class="main" id="main">
        <ErrorBoundary key={route.name + '/' + (route.id ?? '')}>
          <LazyView name={route.name} nightId={route.id} timeMs={timeOf(route)} />
        </ErrorBoundary>
      </main>
      {settings && <SettingsDialog onClose={() => setSettings(false)} />}
      <Toasts />
    </div>
  )
}

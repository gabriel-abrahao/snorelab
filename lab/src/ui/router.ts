import { useEffect, useState } from 'preact/hooks'

/** Hash routes: #/library, #/night/<id>?t=<unixMs>, #/silence/<id>, #/train, #/screening/<id>, #/trends, #/sync */
export interface ViewProps { nightId?: string; timeMs?: number }
export function go(path: string): void { location.hash = '#/' + path }

export const ROUTES = ['library', 'night', 'silence', 'train', 'screening', 'trends', 'sync'] as const
export type RouteName = (typeof ROUTES)[number]
export interface Route { name: RouteName; id?: string; query: Record<string, string>; valid: boolean }

const safeDecode = (s: string) => { try { return decodeURIComponent(s) } catch { return s } }

/** Never throws. Unknown or broken input gives the library route with valid=false. */
export function parseHash(hash: string): Route {
  const h = String(hash ?? '').replace(/^#!?/, '')
  const [path, ...rest] = h.split('?')
  const query: Record<string, string> = {}
  for (const kv of rest.join('?').split('&')) {
    if (!kv) continue
    const i = kv.indexOf('=')
    query[safeDecode(i < 0 ? kv : kv.slice(0, i))] = i < 0 ? '' : safeDecode(kv.slice(i + 1))
  }
  const parts = path.split('/').filter(Boolean)
  const name = (parts[0] ?? '').toLowerCase()
  if (!parts.length) return { name: 'library', query, valid: true }
  if (!(ROUTES as readonly string[]).includes(name)) return { name: 'library', query, valid: false }
  const id = parts[1] ? safeDecode(parts[1]) : undefined
  return { name: name as RouteName, id, query, valid: true }
}

export function hrefFor(name: RouteName, id?: string, query?: Record<string, string | number | undefined>): string {
  let s = '#/' + name + (id ? '/' + encodeURIComponent(id) : '')
  const q = Object.entries(query ?? {}).filter(([, v]) => v !== undefined && v !== '')
  if (q.length) s += '?' + q.map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(String(v))).join('&')
  return s
}

export function timeOf(r: Route): number | undefined {
  const t = Number(r.query.t)
  return r.query.t !== undefined && Number.isFinite(t) && t > 0 ? t : undefined
}

export function useRoute(): Route {
  const [r, set] = useState(() => parseHash(location.hash))
  useEffect(() => {
    const f = () => set(parseHash(location.hash))
    addEventListener('hashchange', f)
    return () => removeEventListener('hashchange', f)
  }, [])
  return r
}

/** Replace the hash without adding a history entry or re-rendering the router consumers' views. */
export function replaceHash(h: string): void { history.replaceState(null, '', h) }

const LAST = 'snorelab.lastNight'
export const lastNight = (): string | undefined => { try { return localStorage.getItem(LAST) || undefined } catch { return undefined } }
export const rememberNight = (id: string): void => { try { localStorage.setItem(LAST, id) } catch { /* private mode */ } }

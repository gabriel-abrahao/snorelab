/* openSnorelab service worker. Hand written, no build step.
 * The app lives in one cache per version (named after a hash of index.html). The page keeps using the
 * version it loaded with; a newer version is built in the background and switched in only when the user
 * reloads, so cached files of two versions are never mixed. */
const APP = 'snorelab-app-', META = 'snorelab-meta', SHARED = 'snorelab-shared'
const SCOPE = self.registration.scope
const url = (p) => new URL(p, SCOPE).href
const FIXED = ['manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png', 'icons/icon.svg']
const OPTIONAL = ['models/yamnet_classes.json', 'models/yamnet.onnx']
const ASSET_RE = /["'`(]((?:\.\.?\/)*(?:[\w-]+\/)*[\w.-]+\.(?:js|mjs|css|woff2|wasm|onnx|json|png|svg|webmanifest))["'`)]/g

async function meta(key, value) {
  const c = await caches.open(META), k = url('meta/' + key)
  if (value === undefined) { const r = await c.match(k); return r ? r.text() : null }
  if (value === null) await c.delete(k); else await c.put(k, new Response(value))
}
async function sha(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(d).slice(0, 8), (b) => b.toString(16).padStart(2, '0')).join('')
}
const ok = (r) => r && r.ok && !(r.headers.get('content-type') || '').includes('text/html')

/** Builds the cache for the index.html on the server right now. Returns its name, or throws if the app is incomplete. */
async function build() {
  const res = await fetch(new Request(url('index.html'), { cache: 'reload' }))
  if (!res.ok) throw new Error('index.html ' + res.status)
  const html = await res.text()
  const name = APP + (await sha(html))
  if ((await caches.keys()).includes(name)) return name
  const cache = await caches.open(name)
  try {
    const seen = new Set(), queue = [], crit = new Set()
    const add = (href) => { const u = new URL(href, SCOPE).href; if (u.startsWith(SCOPE) && !seen.has(u)) { seen.add(u); queue.push(u) } }
    for (const m of html.matchAll(/(?:src|href)="([^"]+)"/g)) { add(m[1]); crit.add(new URL(m[1], SCOPE).href) }
    FIXED.forEach(add)
    const doc = () => new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
    await cache.put(url('index.html'), doc()); await cache.put(SCOPE, doc())
    while (queue.length) {
      const u = queue.shift()
      if (u === url('index.html') || u === SCOPE) continue
      const r = await fetch(u)
      if (!ok(r)) { if (crit.has(u) && /\.(js|css)$/.test(u)) throw new Error('missing ' + u); continue }
      await cache.put(u, r.clone())
      if (/\.m?js$/.test(u) || /\.css$/.test(u)) {
        const text = await r.text()
        for (const m of text.matchAll(ASSET_RE)) { try { add(new URL(m[1], u).href) } catch { /* not a url */ } }
      }
    }
    for (const p of OPTIONAL) { try { const r = await fetch(url(p)); if (ok(r)) await cache.put(url(p), r) } catch { /* model is optional for the shell */ } }
  } catch (e) { await caches.delete(name); throw e }
  return name
}

async function check(announce) {
  const name = await build()
  const cur = await meta('current')
  if (!cur || !(await caches.keys()).includes(cur)) { await meta('current', name); await meta('pending', null); return }
  if (name !== cur) {
    await meta('pending', name)
    if (announce) for (const c of await self.clients.matchAll()) c.postMessage({ type: 'update-ready' })
  }
}

self.addEventListener('install', (e) => { e.waitUntil(check(false).catch(() => undefined).then(() => self.skipWaiting())) })
self.addEventListener('activate', (e) => { e.waitUntil((async () => {
  const cur = await meta('current'), pend = await meta('pending')
  for (const k of await caches.keys()) if (k.startsWith(APP) && k !== cur && k !== pend) await caches.delete(k)
  await self.clients.claim()
})()) })

self.addEventListener('message', (e) => {
  const t = e.data && e.data.type
  if (t === 'check') e.waitUntil(check(true).catch(() => undefined))
  if (t === 'activate') e.waitUntil((async () => {
    const pend = await meta('pending')
    if (!pend) return
    await meta('current', pend); await meta('pending', null)
    for (const k of await caches.keys()) if (k.startsWith(APP) && k !== pend) await caches.delete(k)
    for (const c of await self.clients.matchAll()) c.postMessage({ type: 'reload' })
  })())
})

async function share(request) {
  try {
    const form = await request.formData()
    const cache = await caches.open(SHARED)
    for (const k of await cache.keys()) await cache.delete(k)
    let i = 0
    for (const f of form.getAll('file')) {
      if (typeof f === 'string') continue
      await cache.put(url('shared/' + i++), new Response(f, { headers: { 'content-type': f.type || 'application/zip', 'x-file-name': encodeURIComponent(f.name || 'shared.zip') } }))
    }
  } catch (e) { /* the page will find nothing and say so */ }
  return Response.redirect(url('#/library?shared=1'), 303)
}

self.addEventListener('fetch', (e) => {
  const req = e.request, u = new URL(req.url)
  if (req.method === 'POST' && u.href === url('share-target')) return e.respondWith(share(req))
  if (req.method !== 'GET' || u.origin !== location.origin || !u.href.startsWith(SCOPE) || req.headers.has('range')) return
  e.respondWith((async () => {
    const name = await meta('current'), cache = name ? await caches.open(name) : null
    if (req.mode === 'navigate') {
      const shell = cache && (await cache.match(url('index.html')))
      if (shell) return shell
      try { return await fetch(req) } catch { return new Response('openSnorelab is offline and has not finished installing yet.', { status: 503 }) }
    }
    const hit = cache && (await cache.match(req, { ignoreSearch: true, ignoreVary: true }))
    if (hit) return hit
    try {
      const r = await fetch(req)
      if (cache && ok(r) && !u.pathname.endsWith('/sw.js')) cache.put(req, r.clone())
      return r
    } catch { return new Response('Offline', { status: 503 }) }
  })())
})

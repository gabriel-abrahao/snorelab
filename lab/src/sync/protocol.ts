import { store as defaultStore, type FullStore } from '../core/store'
import { MAX_FILES_PER_NIGHT, Sha256, isNum, safeName, str, uid } from '../core/util'
import { decodeModel, encodeModel, validLabel, validNight, validSettings } from '../core/validate'
import type { Label, ModelBundle, Night, NightFile } from '../types'
import type { Transport } from './transport'

// ---------- manifests: what each side has, and the arithmetic of who needs what
export interface NightInfo {
  id: string; startMs: number; endMs: number; device: string; origin: 'native' | 'stored'; note: string; updatedAt: number; deleted?: boolean
  files: NightFile[]; labels: number
}
export interface ModelInfo { id: string; name: string; updatedAt: number; deleted?: boolean }
/** labels: [id, updatedAt, nightId, deleted 0/1] */
export interface Manifest { v: 1; nights: NightInfo[]; labels: [string, number, string, 0 | 1][]; models: ModelInfo[]; settings: number }
export interface Selection { nights: string[]; models: string[]; settings: boolean }
export type Direction = 'send' | 'get' | 'both'

export async function buildManifest(st: FullStore = defaultStore): Promise<Manifest> {
  const [nights, labels, models, settings] = await Promise.all([st.rawNights(), st.rawLabels(), st.rawModels(), st.rawSettings()])
  const count = new Map<string, number>()
  for (const l of labels) if (!l.deleted) count.set(l.nightId, (count.get(l.nightId) ?? 0) + 1)
  return {
    v: 1,
    nights: nights.map((n) => ({ id: n.id, startMs: n.startMs, endMs: n.endMs, device: n.device, origin: n.origin, note: n.note, updatedAt: n.updatedAt, ...(n.deleted ? { deleted: true } : {}), files: n.files, labels: count.get(n.id) ?? 0 })),
    labels: labels.map((l) => [l.id, l.updatedAt, l.nightId, l.deleted ? 1 : 0]),
    models: models.map((m) => ({ id: m.id, name: m.name, updatedAt: m.updatedAt, ...(m.deleted ? { deleted: true } : {}) })),
    settings: settings.updatedAt,
  }
}

export function parseManifest(x: unknown): Manifest | null {
  const o = x as Record<string, unknown> | null
  if (!o || o.v !== 1 || !Array.isArray(o.nights) || !Array.isArray(o.labels) || !Array.isArray(o.models) || !isNum(o.settings)) return null
  if (o.nights.length > 20000 || o.labels.length > 1_000_000 || o.models.length > 1000) return null
  const nights: NightInfo[] = []
  for (const n of o.nights) {
    const v = validNight({ ...(n as object), spans: [] })
    const r = n as Record<string, unknown>
    if (!v) return null
    nights.push({ id: v.id, startMs: v.startMs, endMs: v.endMs, device: v.device, origin: r.origin === 'native' ? 'native' : 'stored', note: v.note, updatedAt: v.updatedAt, ...(v.deleted ? { deleted: true } : {}), files: v.files, labels: isNum(r.labels) ? r.labels : 0 })
  }
  const labels: Manifest['labels'] = []
  for (const l of o.labels) {
    if (!Array.isArray(l) || typeof l[0] !== 'string' || !isNum(l[1]) || !safeName(l[2]) || l[0].length > 100) return null
    labels.push([l[0], l[1], l[2] as string, l[3] ? 1 : 0])
  }
  const models: ModelInfo[] = []
  for (const m of o.models) {
    const r = m as Record<string, unknown>
    if (!r || typeof r.id !== 'string' || r.id.length > 128 || !isNum(r.updatedAt)) return null
    models.push({ id: r.id, name: str(r.name, 120), updatedAt: r.updatedAt, ...(r.deleted === true ? { deleted: true } : {}) })
  }
  return { v: 1, nights, labels, models, settings: o.settings }
}

export interface Flow { files: NightFile[]; bytes: number; meta: boolean; labels: number }
const none = (): Flow => ({ files: [], bytes: 0, meta: false, labels: 0 })
const labelsOf = (m: Manifest) => { const g = new Map<string, Map<string, number>>(); for (const [id, t, n] of m.labels) { let x = g.get(n); if (!x) g.set(n, (x = new Map())); x.set(id, t) } return g }

/** What `from` would have to send to `to` for one night. */
export function flow(from: Manifest, to: Manifest, id: string): Flow {
  const a = from.nights.find((n) => n.id === id)
  // Deleting a night only frees space on that device, so it is never sent on.
  if (!a || a.deleted) return none()
  const b = to.nights.find((n) => n.id === id && !n.deleted)
  const f = none()
  f.meta = !b || a.updatedAt > b.updatedAt
  if (b?.origin !== 'native') {
    f.files = a.files.filter((x) => !(b?.files.some((y) => y.name === x.name && y.size === x.size)))
    f.bytes = f.files.reduce((s, x) => s + x.size, 0)
  }
  const theirs = labelsOf(to).get(id), mine = labelsOf(from).get(id)
  if (mine) for (const [lid, t] of mine) { const u = theirs?.get(lid); if (u === undefined || u < t) f.labels++ }
  return f
}
export interface NightRow { id: string; here?: NightInfo; there?: NightInfo; send: Flow; get: Flow; same: boolean }
export function diffNights(local: Manifest, remote: Manifest): NightRow[] {
  const ids = new Set([...local.nights.map((n) => n.id), ...remote.nights.map((n) => n.id)])
  return [...ids].map((id) => {
    const send = flow(local, remote, id), get = flow(remote, local, id)
    return { id, here: local.nights.find((n) => n.id === id), there: remote.nights.find((n) => n.id === id), send, get, same: !send.files.length && !send.meta && !send.labels && !get.files.length && !get.meta && !get.labels }
  }).sort((a, b) => (b.here?.startMs ?? b.there?.startMs ?? 0) - (a.here?.startMs ?? a.there?.startMs ?? 0))
}
export const modelsToSend = (from: Manifest, to: Manifest) => from.models.filter((m) => { const t = to.models.find((x) => x.id === m.id); return !t || t.updatedAt < m.updatedAt })

// ---------- the session
export interface Prog { active: boolean; bytes: number; total: number; files: number; filesDone: number; file: string; startedAt: number; speed: number }
export interface SyncState { open: boolean; local: Manifest | null; peer: Manifest | null; out: Prog; inc: Prog; busy: boolean; log: string[]; error: string }
const prog = (): Prog => ({ active: false, bytes: 0, total: 0, files: 0, filesDone: 0, file: '', startedAt: 0, speed: 0 })

const CHUNK = 60000
const WINDOW = 4 * 1024 * 1024
const ACK_EVERY = 1024 * 1024
const MAX_PARTS_BYTES = 64 * 1024 * 1024

type Msg = { t: string; [k: string]: unknown }
interface InFile { x: number; run: string; night: string; name: string; size: number; got: number; acked: number; sha: Sha256; writer?: import('../core/store').FileWriter; skip: boolean }
interface InRun { nights: Map<string, { meta: Night; done: Set<string>; skip: boolean }>; bytes: number }

export class SyncSession {
  state: SyncState = { open: true, local: null, peer: null, out: prog(), inc: prog(), busy: false, log: [], error: '' }
  /** Set false to ignore everything the other device pushes. */
  acceptIncoming = true
  private subs = new Set<(s: SyncState) => void>()
  private rx: Promise<void> = Promise.resolve()
  private xid = 0
  private epoch = 0
  private partId = 0
  private parts = new Map<number, { s: string[]; n: number; size: number }>()
  private inFiles = new Map<number, InFile>()
  private inRuns = new Map<string, InRun>()
  private waitRes = new Map<number, (r: { ok: boolean; why?: string }) => void>()
  private acked = new Map<number, number>()
  private ackWake: (() => void)[] = []
  private waitDone = new Map<string, { ok: () => void; no: (e: Error) => void }>()
  private notifyAt = 0
  private manifestSeq = 0

  constructor(private t: Transport, private st: FullStore = defaultStore) {
    t.onmessage = (d) => this.onData(d)
    t.onclose = () => { this.state.open = false; this.abortAll(new Error('The connection closed')); this.emit(true) }
  }
  subscribe(fn: (s: SyncState) => void) { this.subs.add(fn); return () => void this.subs.delete(fn) }
  private emit(force = false) {
    const now = Date.now()
    if (!force && now - this.notifyAt < 100) return
    this.notifyAt = now
    this.state = { ...this.state }
    this.subs.forEach((f) => f(this.state))
  }
  private note(s: string) { this.state.log = [...this.state.log.slice(-49), s]; this.emit(true) }

  /** Send hello and our manifest. Call once after construction. */
  async start() { await this.refresh() }
  async refresh() {
    this.state.local = await buildManifest(this.st)
    this.emit(true)
    await this.sendJson({ t: 'manifest', m: this.state.local })
  }
  close() { this.t.close() }

  // ---- sending
  private async sendJson(o: Msg) {
    const s = JSON.stringify(o)
    if (s.length <= 20000) return this.t.send(s)
    const id = ++this.partId, n = Math.ceil(s.length / 8000)
    for (let i = 0; i < n; i++) await this.t.send(JSON.stringify({ t: 'part', id, i, n, s: s.slice(i * 8000, (i + 1) * 8000) }))
  }

  /** Runs one exchange. 'get' asks the other device to push to us; 'send' pushes ours; 'both' does both. */
  async transfer(sel: Selection, dir: Direction): Promise<void> {
    if (this.state.busy) throw new Error('A transfer is already running')
    if (!this.state.peer) throw new Error('The other device has not sent its list yet')
    const epoch = this.epoch, run = uid()
    this.state.busy = true; this.state.error = ''
    this.state.out = prog(); this.state.inc = prog(); this.emit(true)
    try {
      await this.freshPeer()
      const jobs: Promise<void>[] = []
      if (dir !== 'send') {
        jobs.push(new Promise<void>((ok, no) => this.waitDone.set(run, { ok, no })))
        await this.refresh()
        await this.sendJson({ t: 'get', run, sel, m: this.state.local })
      }
      if (dir !== 'get') jobs.push(this.push(sel, this.state.peer!, run + 's', epoch))
      await Promise.all(jobs)
      this.note('Done')
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      this.state.error = msg; this.note(msg)
      this.epoch++
      throw e
    } finally {
      this.state.busy = false
      this.state.out.active = this.state.inc.active = false
      await this.closeRuns()
      this.waitDone.clear()
      if (this.state.open) await this.refresh().catch(() => {})
    }
  }

  /** Asks for the other device's current list, so skipping and resuming work from facts, not from an old list. */
  private async freshPeer() {
    const seq = this.manifestSeq
    await this.sendJson({ t: 'getmanifest' })
    const t = Date.now()
    while (this.manifestSeq === seq && Date.now() - t < 4000 && this.t.isOpen) await new Promise((r) => setTimeout(r, 5))
    if (!this.state.peer) throw new Error('The other device did not answer')
  }

  cancel() {
    this.epoch++
    this.abortAll(new Error('Cancelled'))
    void this.sendJson({ t: 'cancel' }).catch(() => {})
  }
  private abortAll(e: Error) {
    for (const w of this.waitDone.values()) w.no(e)
    this.waitDone.clear()
    for (const f of this.waitRes.values()) f({ ok: false, why: e.message })
    this.waitRes.clear()
    this.ackWake.splice(0).forEach((f) => f())
    for (const f of this.inFiles.values()) void f.writer?.abort()
    this.inFiles.clear()
  }

  private async push(sel: Selection, peer: Manifest, run: string, epoch: number) {
    const local = await buildManifest(this.st)
    const out = this.state.out
    const check = () => { if (epoch !== this.epoch) throw new Error('Cancelled'); if (!this.t.isOpen) throw new Error('The connection closed') }
    const ids = sel.nights.filter((id) => safeName(id))
    const plan = ids.map((id) => ({ id, f: flow(local, peer, id) }))
    out.active = true; out.startedAt = Date.now(); out.bytes = 0
    out.total = plan.reduce((s, p) => s + p.f.bytes, 0); out.files = plan.reduce((s, p) => s + p.f.files.length, 0); out.filesDone = 0
    this.emit(true)
    await this.sendJson({ t: 'plan', run, bytes: out.total, files: out.files })

    const wantLabels = new Set(plan.filter((p) => p.f.labels).map((p) => p.id))
    const theirs = new Map(peer.labels.map((l) => [l[0], l[1]]))
    const labels = wantLabels.size ? (await this.st.rawLabels()).filter((l) => wantLabels.has(l.nightId) && (theirs.get(l.id) ?? -1) < l.updatedAt) : []
    const models: { meta: unknown; data: string }[] = []
    const allModels = new Map((await this.st.rawModels()).map((m) => [m.id, m]))
    for (const m of modelsToSend(local, peer)) if (sel.models.includes(m.id) && allModels.has(m.id)) models.push(encodeModel(allModels.get(m.id)!))
    const settings = sel.settings && local.settings > peer.settings ? await this.st.rawSettings() : undefined
    if (labels.length || models.length || settings) await this.sendJson({ t: 'meta', run, labels, models, settings })

    const nights = new Map((await this.st.rawNights()).map((n) => [n.id, n]))
    for (const { id, f } of plan) {
      const n = nights.get(id)
      if (!n || (!f.meta && !f.files.length)) continue
      check()
      await this.sendJson({ t: 'night', run, meta: { ...n, origin: n.origin } })
      for (const file of f.files) { check(); await this.sendFile(run, id, file.name, epoch); out.filesDone++ }
      await this.sendJson({ t: 'nightdone', run, id })
    }
    await this.sendJson({ t: 'done', run })
  }

  private async sendFile(run: string, night: string, name: string, epoch: number) {
    const out = this.state.out
    const blob = await this.st.readFile(night, name)
    const x = ++this.xid
    out.file = name
    this.acked.set(x, 0)
    await this.sendJson({ t: 'file', run, x, night, name, size: blob.size })
    const sha = new Sha256()
    let sent = 0
    const res = new Promise<{ ok: boolean; why?: string }>((ok) => this.waitRes.set(x, ok))
    for (let o = 0; o < blob.size; o += 1 << 20) {
      const big = new Uint8Array(await blob.slice(o, o + (1 << 20)).arrayBuffer())
      for (let p = 0; p < big.length; p += CHUNK) {
        while (sent - (this.acked.get(x) ?? 0) >= WINDOW) {
          if (epoch !== this.epoch || !this.t.isOpen) throw new Error(epoch !== this.epoch ? 'Cancelled' : 'The connection closed')
          await new Promise<void>((r) => this.ackWake.push(r))
        }
        if (epoch !== this.epoch) throw new Error('Cancelled')
        const part = big.subarray(p, p + CHUNK)
        const frame = new Uint8Array(4 + part.length)
        new DataView(frame.buffer).setUint32(0, x)
        frame.set(part, 4)
        await this.t.send(frame)
        sha.update(part)
        sent += part.length; out.bytes += part.length
        const dt = (Date.now() - out.startedAt) / 1000
        out.speed = dt > 0.2 ? out.bytes / dt : 0
        this.emit()
      }
    }
    await this.sendJson({ t: 'eof', x, sha: sha.hex(), size: sent })
    const r = await res
    this.acked.delete(x)
    if (!r.ok) throw new Error(`${name}: ${r.why ?? 'the other device rejected the file'}`)
  }

  // ---- receiving
  private onData(d: string | Uint8Array) {
    if (typeof d !== 'string') { this.rx = this.rx.then(() => this.onChunk(d)).catch((e) => this.fail(e)); return }
    let m: Msg
    try { m = JSON.parse(d); if (!m || typeof m.t !== 'string') return } catch { return }
    if (m.t === 'ack') { if (typeof m.x === 'number') { this.acked.set(m.x, Math.max(this.acked.get(m.x) ?? 0, Number(m.n) || 0)); this.ackWake.splice(0).forEach((f) => f()) }; return }
    if (m.t === 'fileres') { const f = this.waitRes.get(m.x as number); if (f) { this.waitRes.delete(m.x as number); f({ ok: m.ok === true, why: str(m.why, 200) }) }; return }
    if (m.t === 'cancel') { this.epoch++; this.abortAll(new Error('The other device cancelled')); void this.closeRuns(); return }
    if (m.t === 'error') { this.abortAll(new Error(str(m.msg, 300) || 'The other device reported an error')); return }
    this.rx = this.rx.then(() => this.onMsg(m)).catch((e) => this.fail(e))
  }
  private fail(e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    this.state.error = msg; this.note('Error: ' + msg)
    this.epoch++
    void this.closeRuns()
    void this.sendJson({ t: 'error', msg }).catch(() => {})
    this.abortAll(new Error(msg))
  }

  private async onMsg(m: Msg): Promise<void> {
    switch (m.t) {
      case 'part': {
        const id = Number(m.id), n = Number(m.n), i = Number(m.i)
        if (!Number.isInteger(id) || !Number.isInteger(n) || n < 1 || n > 100000 || !Number.isInteger(i) || i < 0 || i >= n || typeof m.s !== 'string') throw new Error('Bad message part')
        let p = this.parts.get(id)
        if (!p) this.parts.set(id, (p = { s: new Array(n), n, size: 0 }))
        p.s[i] = m.s; p.size += m.s.length
        if (p.size > MAX_PARTS_BYTES) throw new Error('Message too large')
        if (p.s.filter((x) => x !== undefined).length === p.n) { this.parts.delete(id); await this.onMsg(JSON.parse(p.s.join(''))) }
        return
      }
      case 'manifest': {
        const mf = parseManifest(m.m)
        if (!mf) throw new Error('The other device sent a list we could not read')
        this.state.peer = mf; this.manifestSeq++; this.state.local = await buildManifest(this.st); this.emit(true)
        return
      }
      case 'getmanifest': return this.refresh()
      case 'get': {
        const mf = parseManifest(m.m), sel = parseSelection(m.sel), run = str(m.run, 40)
        if (!mf || !sel || !run) throw new Error('Bad request')
        if (!this.acceptIncoming) return
        this.state.out = prog(); this.state.busy = true; this.emit(true)
        const epoch = this.epoch
        void this.push(sel, mf, run, epoch).catch((e) => this.fail(e)).finally(() => { this.state.busy = false; this.state.out.active = false; this.emit(true) })
        return
      }
      case 'plan': {
        if (!this.acceptIncoming) return
        const inc = this.state.inc
        inc.active = true; inc.startedAt = Date.now(); inc.bytes = 0; inc.filesDone = 0
        inc.total = isNum(m.bytes) ? m.bytes : 0; inc.files = isNum(m.files) ? m.files : 0
        this.emit(true)
        return
      }
      case 'meta': return this.onMeta(m)
      case 'night': return this.onNight(m)
      case 'file': return this.onFile(m)
      case 'eof': return this.onEof(m)
      case 'nightdone': {
        const run = this.inRuns.get(str(m.run, 40)), id = str(m.id, 120)
        const c = run?.nights.get(id)
        if (c) { await this.finalizeNight(c.meta, c.done, c.skip); run!.nights.delete(id) }
        return
      }
      case 'done': {
        const run = str(m.run, 40)
        this.inRuns.delete(run)
        this.state.inc.active = false
        this.waitDone.get(run)?.ok() // pushes the other side starts on its own carry a run id nobody waits for
        this.waitDone.delete(run)
        this.note('Received data from the other device')
        await this.refresh()
        return
      }
    }
  }

  private async onMeta(m: Msg) {
    if (!this.acceptIncoming) return
    const labels: Label[] = []
    for (const l of Array.isArray(m.labels) ? m.labels.slice(0, 500000) : []) { const v = validLabel(l); if (v) labels.push(v) }
    // a label for a native-only unknown night is harmless; labels never touch files
    if (labels.length) await this.st.mergeLabels(labels)
    for (const x of Array.isArray(m.models) ? m.models.slice(0, 200) : []) {
      const o = x as { meta?: unknown; data?: unknown }
      const model: ModelBundle | null = typeof o?.data === 'string' ? decodeModel(o.meta, o.data) : null
      if (!model) throw new Error('A model from the other device was invalid')
      await this.st.mergeModel(model)
    }
    if (m.settings) {
      const s = validSettings(m.settings)
      if (!s) throw new Error('Settings from the other device were invalid')
      await this.st.mergeSettings(s)
    }
  }

  private async onNight(m: Msg) {
    if (!this.acceptIncoming) return
    const meta = validNight(m.meta)
    if (!meta) throw new Error('A night from the other device was invalid')
    const run = str(m.run, 40)
    let r = this.inRuns.get(run)
    if (!r) this.inRuns.set(run, (r = { nights: new Map(), bytes: 0 }))
    const have = await this.st.night(meta.id)
    r.nights.set(meta.id, { meta, done: new Set(), skip: have?.origin === 'native' || meta.deleted === true })
  }

  private async onFile(m: Msg) {
    const run = str(m.run, 40), x = Number(m.x), name = m.name, size = m.size, night = str(m.night, 120)
    const c = this.inRuns.get(run)?.nights.get(night)
    if (!this.acceptIncoming || !c) throw new Error('Unexpected file')
    if (!Number.isInteger(x) || x < 1 || this.inFiles.has(x)) throw new Error('Bad file number')
    if (!safeName(name) || !isNum(size) || !Number.isInteger(size) || size < 0) throw new Error('Bad file name or size')
    const decl = c.meta.files.find((f) => f.name === name)
    if (!decl || decl.size !== size) throw new Error('File does not match the night description')
    if (c.meta.files.length > MAX_FILES_PER_NIGHT) throw new Error('Too many files')
    const f: InFile = { x, run, night, name: name as string, size, got: 0, acked: 0, sha: new Sha256(), skip: c.skip }
    if (!f.skip) { f.writer = await this.st.openWriter(night, f.name); this.state.inc.file = f.name }
    this.inFiles.set(x, f)
  }

  private async onChunk(d: Uint8Array) {
    if (d.length < 4) return
    const x = new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(0)
    const f = this.inFiles.get(x)
    if (!f) return
    const data = d.subarray(4)
    f.got += data.length
    if (f.got > f.size) { this.inFiles.delete(x); await f.writer?.abort(); throw new Error(`${f.name}: more data than announced`) }
    this.state.inc.bytes += data.length
    const inc = this.state.inc, dt = (Date.now() - inc.startedAt) / 1000
    inc.speed = dt > 0.2 ? inc.bytes / dt : 0
    if (!f.skip) { f.sha.update(data); await f.writer!.write(data) }
    if (f.got - f.acked >= ACK_EVERY) { f.acked = f.got; void this.sendJson({ t: 'ack', x, n: f.got }).catch(() => {}) }
    this.emit()
  }

  private async onEof(m: Msg) {
    const x = Number(m.x), f = this.inFiles.get(x)
    if (!f) return
    this.inFiles.delete(x)
    const ok = f.got === f.size && (f.skip || f.sha.hex() === m.sha)
    if (ok && !f.skip) await f.writer!.close()
    else await f.writer?.abort()
    if (ok) {
      this.inRuns.get(f.run)?.nights.get(f.night)?.done.add(f.name)
      this.state.inc.filesDone++
    }
    await this.sendJson({ t: 'fileres', x, ok, why: ok ? '' : f.got !== f.size ? 'incomplete' : 'checksum mismatch' })
  }

  /** Writes the Night record for what actually arrived. Partial nights keep their complete files, so the next run resumes. */
  private async finalizeNight(meta: Night, done: Set<string>, skip: boolean) {
    if (meta.deleted) return
    const cur = await this.st.night(meta.id)
    if (cur?.origin === 'native') {
      if (meta.updatedAt > cur.updatedAt) await this.st.mergeNight({ ...cur, note: meta.note, updatedAt: meta.updatedAt })
      return
    }
    if (skip) return
    const files = new Map<string, NightFile>()
    if (cur) for (const f of cur.files) files.set(f.name, f)
    for (const f of meta.files) if (done.has(f.name)) files.set(f.name, f)
    if (!files.size && !cur) return
    const newer = cur && cur.updatedAt > meta.updatedAt
    const spans = (cur && newer && cur.spans.length ? cur.spans : meta.spans).filter((s) => files.has(s.file))
    await this.st.mergeNight({
      ...meta, origin: 'stored', files: [...files.values()], spans,
      note: newer ? cur.note : meta.note, updatedAt: Math.max(meta.updatedAt, cur?.updatedAt ?? 0),
    }, true)
  }

  /** Finalise whatever arrived before a run ended, cancelled or failed. */
  private async closeRuns() {
    for (const f of this.inFiles.values()) await f.writer?.abort()
    this.inFiles.clear()
    for (const r of this.inRuns.values()) for (const c of r.nights.values()) if (c.done.size) await this.finalizeNight(c.meta, c.done, c.skip).catch(() => {})
    this.inRuns.clear()
  }
}

function parseSelection(x: unknown): Selection | null {
  const o = x as Record<string, unknown> | null
  if (!o || !Array.isArray(o.nights) || !Array.isArray(o.models)) return null
  if (o.nights.length > 20000 || o.models.length > 1000) return null
  return { nights: o.nights.filter((s): s is string => typeof s === 'string' && !!safeName(s)), models: o.models.filter((s): s is string => typeof s === 'string' && s.length < 129), settings: o.settings === true }
}

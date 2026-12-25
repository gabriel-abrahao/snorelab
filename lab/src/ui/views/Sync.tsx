import { useEffect, useRef, useState } from 'preact/hooks'
import { errText, fmtBytes, fmtDateTime } from '../../core/fmt'
import { store } from '../../core/store'
import { Pairing, allowLocalAddresses, type PairState } from '../../sync/pair'
import { diffNights, modelsToSend, SyncSession, type Direction, type SyncState } from '../../sync/protocol'
import { qrSvg, scanQr, type Scanner } from '../../sync/qr'
import type { ViewProps } from '../router'

/** The connection outlives this view, so you can look at the library while a transfer runs. */
const live: { pairing?: Pairing; session?: SyncSession } = {}

function Code({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div class="stack">
      <div role="img" aria-label={label} style={{ width: 'min(100%, 340px)', background: '#fff', padding: '4px', borderRadius: '6px', alignSelf: 'center' }} dangerouslySetInnerHTML={{ __html: qrSvg(text) }} />
      <textarea readOnly rows={3} aria-label={label + ' as text'} value={text} style={{ width: '100%', boxSizing: 'border-box', fontFamily: 'monospace', fontSize: '.75rem' }} onFocus={(e) => e.currentTarget.select()} />
      <button class="btn" onClick={() => { void navigator.clipboard?.writeText(text).then(() => setCopied(true)).catch(() => {}); setTimeout(() => setCopied(false), 2000) }}>{copied ? 'Copied' : 'Copy text'}</button>
    </div>
  )
}

function Scan({ onText }: { onText: (t: string) => void }) {
  const video = useRef<HTMLVideoElement>(null)
  const [on, setOn] = useState(false)
  const [err, setErr] = useState('')
  useEffect(() => {
    if (!on) return
    let sc: Scanner | undefined, dead = false
    scanQr(video.current!, (t) => { if (t.startsWith('SL1.')) { setOn(false); onText(t) } }).then((s) => { if (dead) s.stop(); else sc = s }).catch((e) => { setErr(errText(e).includes('Permission') ? 'Camera permission was denied. Paste the text instead.' : 'No camera available. Paste the text instead.'); setOn(false) })
    return () => { dead = true; sc?.stop() }
  }, [on])
  return (
    <div class="stack">
      <button class="btn" onClick={() => { setErr(''); setOn(!on) }}>{on ? 'Stop camera' : 'Scan with camera'}</button>
      {on && <video ref={video} muted playsInline style={{ width: '100%', maxWidth: '420px', borderRadius: '6px', alignSelf: 'center' }} />}
      {err && <span class="error" role="alert">{err}</span>}
    </div>
  )
}

function Paste({ label, onText, cta }: { label: string; onText: (t: string) => void; cta: string }) {
  const [v, setV] = useState('')
  return (
    <div class="stack">
      <textarea rows={3} aria-label={label} placeholder={label} value={v} onInput={(e) => setV(e.currentTarget.value)} style={{ width: '100%', boxSizing: 'border-box', fontFamily: 'monospace', fontSize: '.75rem' }} />
      <button class="btn primary" disabled={!v.trim()} onClick={() => onText(v)}>{cta}</button>
    </div>
  )
}

type Mode = 'start' | 'host' | 'join'
export function Sync(_props: ViewProps) {
  const [mode, setMode] = useState<Mode>('start')
  const [code, setCode] = useState('')
  const [pstate, setPstate] = useState<PairState>(live.pairing?.state ?? 'idle')
  const [err, setErr] = useState('')
  const [hint, setHint] = useState('')
  const [st, setSt] = useState<SyncState | null>(live.session?.state ?? null)

  const connect = (p: Pairing) => {
    live.pairing = p
    p.onstate = (s, why) => { setPstate(s); if (why) setErr(why) }
    void p.transport.then((t) => {
      const s = new SyncSession(t, store)
      live.session = s
      s.subscribe(setSt)
      setSt(s.state)
      void s.start()
    }).catch(() => {})
  }
  useEffect(() => {
    if (live.session) { const off = live.session.subscribe(setSt); setSt(live.session.state); return off }
    if (live.pairing) { live.pairing.onstate = (s, why) => { setPstate(s); if (why) setErr(why) }; setPstate(live.pairing.state) }
  }, [])

  const begin = async (m: Mode) => {
    setErr(''); setCode(''); setMode(m); live.pairing?.close(); live.session = undefined; setSt(null)
    const cam = await allowLocalAddresses()
    setHint(cam === 'granted' ? '' : 'Camera access was not given, so the code may use a network name instead of an address. Allow the camera if the other device cannot connect.')
    const p = new Pairing()
    connect(p)
    if (m === 'host') try { setCode(await p.createOffer()) } catch (e) { setErr(errText(e)) }
  }
  const join = async (text: string) => {
    setErr('')
    try { setCode(await live.pairing!.acceptOffer(text)) } catch (e) { setErr(errText(e)) }
  }
  const finish = async (text: string) => {
    setErr('')
    try { await live.pairing!.acceptAnswer(text) } catch (e) { setErr(errText(e)) }
  }
  const disconnect = () => { live.session?.close(); live.pairing?.close(); live.session = undefined; live.pairing = undefined; setSt(null); setMode('start'); setCode(''); setPstate('idle') }

  const connected = !!st?.open
  return (
    <div class="stack">
      <h2>Sync</h2>
      <p class="muted">Move nights, labels, models and settings between your phone and your computer. Both devices must be on the same Wi-Fi. Nothing goes through a server.</p>
      {err && <p class="error" role="alert">{err}</p>}
      {connected ? <Connected st={st!} onDisconnect={disconnect} /> : (
        <>
          {mode === 'start' && (
            <div class="card stack">
              <b>Connect two devices</b>
              <span>Pick one device to start. It shows a code. The other device scans or pastes it, then shows a reply code that the first device scans or pastes back.</span>
              <div class="row" style={{ flexWrap: 'wrap', gap: '.5rem' }}>
                <button class="btn primary" onClick={() => void begin('host')}>Start here</button>
                <button class="btn" onClick={() => void begin('join')}>Join from this device</button>
              </div>
            </div>
          )}
          {mode === 'host' && (
            <>
              <div class="card stack">
                <b>Step 1: show this code</b>
                {hint && <span class="muted">{hint}</span>}
                {code ? <Code text={code} label="Pairing code" /> : <span class="muted">Preparing the code...</span>}
                <span class="muted">On the other device, open Sync, choose "Join from this device" and scan this code, or paste the text.</span>
              </div>
              <div class="card stack">
                <b>Step 2: enter the reply</b>
                <span class="muted">The other device will show a reply code. Scan it here, or paste its text.</span>
                <Scan onText={(t) => void finish(t)} />
                <Paste label="Paste the reply text" cta="Connect" onText={(t) => void finish(t)} />
                {pstate === 'connecting' && <span role="status">Connecting...</span>}
              </div>
            </>
          )}
          {mode === 'join' && (
            <>
              <div class="card stack">
                <b>Step 1: get the first code</b>
                {hint && <span class="muted">{hint}</span>}
                <span class="muted">On the other device, choose "Start here". Scan the code it shows, or paste its text.</span>
                {!code && <><Scan onText={(t) => void join(t)} /><Paste label="Paste the first code" cta="Use this code" onText={(t) => void join(t)} /></>}
              </div>
              {code && (
                <div class="card stack">
                  <b>Step 2: show this reply</b>
                  <Code text={code} label="Reply code" />
                  <span class="muted">Scan this on the first device, or copy the text there. {pstate === 'connecting' ? 'Waiting for it...' : ''}</span>
                </div>
              )}
            </>
          )}
          {mode !== 'start' && <button class="btn" onClick={disconnect}>Start over</button>}
          {pstate === 'failed' && <p class="error" role="alert">The connection failed. Start over and check that both devices are on the same Wi-Fi.</p>}
        </>
      )}
    </div>
  )
}

const speed = (b: number) => fmtBytes(b) + '/s'
function ProgressRow({ title, p }: { title: string; p: SyncState['out'] }) {
  if (!p.active && !p.bytes) return null
  const eta = p.speed > 0 && p.total > p.bytes ? ` · about ${Math.ceil((p.total - p.bytes) / p.speed)} s left` : ''
  return (
    <div class="stack" role="status">
      <span>{title}: {fmtBytes(p.bytes)} of {fmtBytes(p.total)} · {p.filesDone} of {p.files} files{p.speed ? ` · ${speed(p.speed)}` : ''}{eta}</span>
      <progress class="progress" max={p.total || 1} value={p.bytes} />
      {p.active && p.file && <span class="muted">{p.file}</span>}
    </div>
  )
}

function Connected({ st, onDisconnect }: { st: SyncState; onDisconnect: () => void }) {
  const session = live.session!
  const [pickN, setPickN] = useState<Set<string> | null>(null)
  const [pickM, setPickM] = useState<Set<string> | null>(null)
  const [pickS, setPickS] = useState(true)
  const [err, setErr] = useState('')
  if (!st.peer || !st.local) return <div class="card"><span role="status">Connected. Waiting for the other device's list...</span></div>
  const rows = diffNights(st.local, st.peer)
  const models = [...new Map([...st.local.models, ...st.peer.models].filter((m) => !m.deleted).map((m) => [m.id, m])).values()]
  const settingsDiffer = st.local.settings !== st.peer.settings
  const nightSel = pickN ?? new Set(rows.filter((r) => !r.same && !r.here?.deleted && !r.there?.deleted).map((r) => r.id))
  const modelSel = pickM ?? new Set(models.filter((m) => modelsToSend(st.local!, st.peer!).some((x) => x.id === m.id) || modelsToSend(st.peer!, st.local!).some((x) => x.id === m.id)).map((m) => m.id))
  const flip = (set: Set<string>, id: string, put: (s: Set<string>) => void) => { const n = new Set(set); n.has(id) ? n.delete(id) : n.add(id); put(n) }
  const chosen = rows.filter((r) => nightSel.has(r.id))
  const sendBytes = chosen.reduce((a, r) => a + r.send.bytes, 0), getBytes = chosen.reduce((a, r) => a + r.get.bytes, 0)
  const go = async (dir: Direction) => {
    setErr('')
    try { await session.transfer({ nights: [...nightSel], models: [...modelSel], settings: pickS && settingsDiffer }, dir) } catch (e) { setErr(errText(e)) }
  }
  const busy = st.busy

  return (
    <>
      <div class="card stack">
        <div class="row" style={{ flexWrap: 'wrap', gap: '.5rem', alignItems: 'center' }}>
          <b class="grow">Connected</b>
          <span class="chip">{rows.length} night{rows.length === 1 ? '' : 's'} known</span>
          <button class="btn" onClick={onDisconnect}>Disconnect</button>
        </div>
        <span class="muted">Tick what to move. Files already on the other side are skipped, and a stopped transfer continues where it left off. Deleting a night on one device never deletes it on the other.</span>
        <div class="row" style={{ flexWrap: 'wrap', gap: '.5rem' }}>
          <button class="btn primary" disabled={busy || !chosen.length} onClick={() => void go('send')}>Send ({fmtBytes(sendBytes)})</button>
          <button class="btn primary" disabled={busy || !chosen.length} onClick={() => void go('get')}>Get ({fmtBytes(getBytes)})</button>
          <button class="btn" disabled={busy || !chosen.length} onClick={() => void go('both')}>Both ways</button>
          {busy && <button class="btn danger" onClick={() => session.cancel()}>Cancel</button>}
          <button class="btn" disabled={busy} onClick={() => setPickN(new Set(nightSel.size ? [] : rows.map((r) => r.id)))}>{nightSel.size ? 'Select none' : 'Select all'}</button>
        </div>
        <ProgressRow title="Sending" p={st.out} />
        <ProgressRow title="Receiving" p={st.inc} />
        {(err || st.error) && <span class="error" role="alert">{err || st.error}</span>}
      </div>

      <div class="card stack">
        <b>Nights</b>
        {rows.length === 0 && <span class="muted">Neither device has any nights yet.</span>}
        <ul class="stack" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
          {rows.map((r) => {
            const info = r.here ?? r.there!
            const side = (n: typeof r.here, who: string) => !n ? `${who}: not there` : n.deleted ? `${who}: removed to free space` : `${who}: ${n.files.length} files, ${fmtBytes(n.files.reduce((a, f) => a + f.size, 0))}, ${n.labels} labels${n.origin === 'native' ? ', recorder folder' : ''}`
            const need = [r.send.files.length || r.send.meta || r.send.labels ? `send ${r.send.files.length ? fmtBytes(r.send.bytes) : 'details'}` : '', r.get.files.length || r.get.meta || r.get.labels ? `get ${r.get.files.length ? fmtBytes(r.get.bytes) : 'details'}` : ''].filter(Boolean).join(', ')
            return (
              <li key={r.id}>
                <label class="row" style={{ gap: '.5rem', alignItems: 'flex-start', padding: '.25rem 0' }}>
                  <input type="checkbox" checked={nightSel.has(r.id)} disabled={busy} onChange={() => flip(nightSel, r.id, setPickN)} />
                  <span class="stack grow">
                    <b>{fmtDateTime(info.startMs)}</b>
                    <span class="muted">{side(r.here, 'This device')}</span>
                    <span class="muted">{side(r.there, 'Other device')}</span>
                    {r.same ? <span class="chip">In sync</span> : <span class="chip">{need}</span>}
                  </span>
                </label>
              </li>
            )
          })}
        </ul>
      </div>

      <div class="card stack">
        <b>Models and settings</b>
        {models.length === 0 && <span class="muted">No trained models yet.</span>}
        {models.map((m) => {
          const a = st.local!.models.find((x) => x.id === m.id), b = st.peer!.models.find((x) => x.id === m.id)
          return (
            <label key={m.id} class="row" style={{ gap: '.5rem' }}>
              <input type="checkbox" checked={modelSel.has(m.id)} disabled={busy} onChange={() => flip(modelSel, m.id, setPickM)} />
              <span class="grow">{m.name || m.id.slice(0, 8)} <span class="muted">{a && b ? (a.updatedAt === b.updatedAt ? 'on both' : 'differs') : a ? 'only here' : 'only on the other device'}</span></span>
            </label>
          )
        })}
        <label class="row" style={{ gap: '.5rem' }}>
          <input type="checkbox" checked={pickS && settingsDiffer} disabled={busy || !settingsDiffer} onChange={() => setPickS(!pickS)} />
          <span>Settings (label names, colours, gain, silence gate) <span class="muted">{settingsDiffer ? (st.local.settings > st.peer.settings ? 'newer here' : 'newer on the other device') : 'same'}</span></span>
        </label>
        <span class="muted">When both sides changed the same label, model or setting, the most recent change wins.</span>
      </div>

      {st.log.length > 0 && <details class="card"><summary>Activity</summary><ul>{st.log.slice(-10).map((l, i) => <li key={i}>{l}</li>)}</ul></details>}
    </>
  )
}

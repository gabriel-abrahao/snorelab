import { deflateSync, inflateSync } from 'fflate'
import { b64urlDecode, b64urlEncode } from '../core/util'

/** The only SDP fields a data-channel-only connection needs. Everything else is rebuilt on the other side. */
export interface Compact { k: 'o' | 'a'; u: string; p: string; f: string; c: [string, number, ('s' | undefined)?][] }
export type Kind = 'offer' | 'answer'
const PREFIX = 'SL1.'
const MAX_CANDIDATES = 8

const v4 = (s: string) => /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(s) && s.split('.').every((x) => +x <= 255)
const v6 = (s: string) => /^[0-9a-fA-F:.]{2,45}$/.test(s) && (s.match(/:/g)?.length ?? 0) >= 2 && !/:::/.test(s) && (s.match(/::/g)?.length ?? 0) <= 1
const mdns = (s: string) => /^[0-9a-fA-F-]{36}\.local$/.test(s)
const hostOk = (s: string) => v4(s) || v6(s) || mdns(s)

/** SDP text to a short string for a QR code or for pasting. */
export function compactSdp(sdp: string, kind: Kind): string {
  const line = (re: RegExp) => re.exec(sdp)?.[1]?.trim()
  const u = line(/^a=ice-ufrag:(.+)$/m), p = line(/^a=ice-pwd:(.+)$/m), fp = line(/^a=fingerprint:sha-256 ([0-9A-Fa-f:]+)\s*$/m)
  if (!u || !p || !fp) throw new Error('The connection description is missing required fields')
  const cands: { rank: number; v: Compact['c'][number] }[] = []
  for (const m of sdp.matchAll(/^a=candidate:\S+ 1 udp \d+ (\S+) (\d+) typ (host|srflx)/gm)) {
    const [, ip, port, typ] = m
    if (!hostOk(ip) || /^fe80/i.test(ip) || ip.startsWith('169.254.')) continue
    const rank = v4(ip) ? 0 : mdns(ip) ? 1 : 2
    cands.push({ rank, v: typ === 'srflx' ? [ip, +port, 's'] : [ip, +port] })
  }
  cands.sort((a, b) => a.rank - b.rank)
  const c: Compact = { k: kind === 'offer' ? 'o' : 'a', u, p, f: b64urlEncode(Uint8Array.from(fp.split(':').map((h) => parseInt(h, 16)))), c: cands.slice(0, MAX_CANDIDATES).map((x) => x.v) }
  if (!c.c.length) throw new Error('No network address found. Connect both devices to the same Wi-Fi and try again.')
  return PREFIX + b64urlEncode(deflateSync(new TextEncoder().encode(JSON.stringify(c)), { level: 9 }))
}

/** Strict parse of text from a QR code or the clipboard. Throws a plain-English error for anything unexpected. */
export function parseCompact(text: string, kind: Kind): Compact {
  const t = String(text).replace(/\s+/g, '')
  if (!t.startsWith(PREFIX) || t.length > 4000) throw new Error('This is not an openSnorelab pairing code')
  let o: Record<string, unknown>
  try { o = JSON.parse(new TextDecoder().decode(inflateSync(b64urlDecode(t.slice(PREFIX.length))))) } catch { throw new Error('The pairing code is damaged. Copy it again or rescan.') }
  const bad = (why: string) => new Error('Invalid pairing code: ' + why)
  const keys = Object.keys(o ?? {}).sort().join()
  if (keys !== 'c,f,k,p,u') throw bad('unexpected fields')
  if (o.k !== (kind === 'offer' ? 'o' : 'a')) throw new Error(kind === 'offer' ? 'This is an answer code, not the first code. Scan the code on the other device that says "Step 1".' : 'This is the first code, not the reply. Scan the reply code instead.')
  if (typeof o.u !== 'string' || !/^[A-Za-z0-9+/]{4,64}$/.test(o.u)) throw bad('ufrag')
  if (typeof o.p !== 'string' || !/^[A-Za-z0-9+/]{22,128}$/.test(o.p)) throw bad('password')
  if (typeof o.f !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(o.f) || b64urlDecode(o.f).length !== 32) throw bad('fingerprint')
  if (!Array.isArray(o.c) || o.c.length < 1 || o.c.length > 16) throw bad('addresses')
  const c: Compact['c'] = []
  for (const e of o.c) {
    if (!Array.isArray(e) || e.length < 2 || e.length > 3 || typeof e[0] !== 'string' || !hostOk(e[0]) || !Number.isInteger(e[1]) || e[1] < 1 || e[1] > 65535 || (e.length === 3 && e[2] !== 's')) throw bad('address')
    c.push(e.length === 3 ? [e[0], e[1], 's'] : [e[0], e[1]])
  }
  return { k: o.k as Compact['k'], u: o.u, p: o.p, f: o.f, c }
}

/** Rebuilds a complete SDP for a data-channel-only session. */
export function expandSdp(text: string, kind: Kind): RTCSessionDescriptionInit {
  const c = parseCompact(text, kind)
  const fp = Array.from(b64urlDecode(c.f), (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':')
  const lines = [
    'v=0', 'o=- 4611731400430051336 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0', 'a=msid-semantic: WMS',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0', `a=ice-ufrag:${c.u}`, `a=ice-pwd:${c.p}`,
    `a=fingerprint:sha-256 ${fp}`, `a=setup:${kind === 'offer' ? 'actpass' : 'active'}`, 'a=mid:0', 'a=sctp-port:5000', 'a=max-message-size:262144',
  ]
  c.c.forEach(([ip, port, t], i) => lines.push(`a=candidate:${i + 1} 1 udp ${2122260223 - i * 256} ${ip} ${port} typ ${t ? 'srflx raddr 0.0.0.0 rport 0' : 'host'}`))
  lines.push('a=end-of-candidates')
  return { type: kind, sdp: lines.join('\r\n') + '\r\n' }
}

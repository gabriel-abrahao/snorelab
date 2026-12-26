import { describe, expect, it } from 'vitest'
import { Sha256, sha256Hex } from '../src/core/util'
import { compactSdp, expandSdp, parseCompact } from '../src/sync/sdp'
import { deflateSync } from 'fflate'
import { b64urlEncode } from '../src/core/util'

const FP = Array.from({ length: 32 }, (_, i) => ((i * 37 + 11) & 255).toString(16).padStart(2, '0').toUpperCase()).join(':')
const sdp = (setup: string, extra = '') => `v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE 0\r\na=extmap-allow-mixed\r\na=msid-semantic: WMS\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 0.0.0.0\r\na=candidate:1 1 udp 2113937151 192.168.1.23 54321 typ host generation 0 network-cost 999\r\na=candidate:2 1 udp 2113937151 fe80::1 5000 typ host\r\na=candidate:3 1 tcp 1518280447 192.168.1.23 9 typ host tcptype active\r\na=candidate:4 1 udp 2113937151 7c1a4b3e-1111-2222-3333-444455556666.local 40000 typ host\r\na=candidate:5 1 udp 2113937151 2001:db8::5 40001 typ host\r\n${extra}a=ice-ufrag:AbCd\r\na=ice-pwd:0123456789abcdefghijkl+/\r\na=ice-options:trickle\r\na=fingerprint:sha-256 ${FP}\r\na=setup:${setup}\r\na=mid:0\r\na=sctp-port:5000\r\na=max-message-size:262144\r\n`

describe('compact SDP', () => {
  it('keeps only the needed fields, orders IPv4 first, drops tcp and link-local', () => {
    const t = compactSdp(sdp('actpass'), 'offer')
    expect(t.startsWith('SL1.')).toBe(true); expect(t.length).toBeLessThan(260)
    const c = parseCompact(t, 'offer')
    expect(c).toMatchObject({ u: 'AbCd', p: '0123456789abcdefghijkl+/' })
    expect(c.c).toEqual([['192.168.1.23', 54321], ['7c1a4b3e-1111-2222-3333-444455556666.local', 40000], ['2001:db8::5', 40001]])
  })
  it('expands to an SDP with the same ice credentials, fingerprint and candidates', () => {
    const d = expandSdp(compactSdp(sdp('actpass'), 'offer'), 'offer')
    expect(d.type).toBe('offer')
    expect(d.sdp).toContain('a=ice-ufrag:AbCd'); expect(d.sdp).toContain(`a=fingerprint:sha-256 ${FP}`); expect(d.sdp).toContain('a=setup:actpass')
    expect(d.sdp).toContain('a=candidate:1 1 udp 2122260223 192.168.1.23 54321 typ host'); expect(d.sdp).toContain('m=application 9 UDP/DTLS/SCTP webrtc-datachannel')
    expect(expandSdp(compactSdp(sdp('active'), 'answer'), 'answer').sdp).toContain('a=setup:active')
  })
  it('tolerates whitespace from pasting', () => {
    const t = compactSdp(sdp('actpass'), 'offer')
    expect(parseCompact(' ' + t.slice(0, 20) + '\n' + t.slice(20) + '\n', 'offer').u).toBe('AbCd')
  })
  it('rejects wrong kind, garbage and hostile fields', () => {
    const t = compactSdp(sdp('actpass'), 'offer')
    expect(() => parseCompact(t, 'answer')).toThrow(/first code/)
    expect(() => parseCompact('hello', 'offer')).toThrow(/not an openSnorelab/)
    expect(() => parseCompact('SL1.@@@', 'offer')).toThrow(/damaged/)
    const enc = (o: unknown) => 'SL1.' + b64urlEncode(deflateSync(new TextEncoder().encode(JSON.stringify(o))))
    const ok = { k: 'o', u: 'AbCd', p: '0123456789abcdefghijkl', f: b64urlEncode(new Uint8Array(32)), c: [['10.0.0.1', 5000]] }
    expect(parseCompact(enc(ok), 'offer').u).toBe('AbCd')
    for (const bad of [
      { ...ok, u: 'a\r\na=evil:1' }, { ...ok, p: 'short' }, { ...ok, f: 'AAAA' }, { ...ok, c: [] }, { ...ok, c: [['10.0.0.1', 0]] }, { ...ok, c: [['10.0.0.1', 70000]] },
      { ...ok, c: [['999.1.1.1', 5000]] }, { ...ok, c: [['evil.example.com', 5000]] }, { ...ok, c: [['10.0.0.1 typ host\r\na=x', 5000]] }, { ...ok, extra: 1 }, { ...ok, c: new Array(20).fill(['10.0.0.1', 1]) },
    ]) expect(() => parseCompact(enc(bad), 'offer')).toThrow()
  })
  it('refuses an SDP without addresses', () => { expect(() => compactSdp(sdp('actpass').replace(/a=candidate.*\r\n/g, ''), 'offer')).toThrow(/No network address/) })
})
describe('Sha256', () => {
  it('matches WebCrypto for odd sizes and chunkings', async () => {
    for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 100003]) {
      const d = new Uint8Array(n).map((_, i) => (i * 31 + 7) & 255)
      const h = new Sha256()
      for (let o = 0; o < n; o += 77) h.update(d.subarray(o, o + 77))
      expect(h.hex()).toBe(await sha256Hex(d))
    }
  })
})

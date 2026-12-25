import { dataChannelTransport, type Transport } from './transport'
import { compactSdp, expandSdp } from './sdp'

export type PairState = 'idle' | 'offering' | 'waiting-answer' | 'answering' | 'connecting' | 'open' | 'failed' | 'closed'

/** Asks for the camera first: with permission, Chrome puts real LAN addresses in the offer instead of mDNS names. */
export async function allowLocalAddresses(): Promise<'granted' | 'denied' | 'none'> {
  if (!navigator.mediaDevices?.getUserMedia) return 'none'
  try {
    const s = await navigator.mediaDevices.getUserMedia({ video: true })
    s.getTracks().forEach((t) => t.stop())
    return 'granted'
  } catch (e) { return (e as DOMException).name === 'NotFoundError' ? 'none' : 'denied' }
}

/** One side of the manual pairing handshake. No signalling server, no STUN unless iceServers is given. */
export class Pairing {
  state: PairState = 'idle'
  onstate: ((s: PairState, why?: string) => void) | null = null
  readonly transport: Promise<Transport>
  private pc: RTCPeerConnection
  private resolveT!: (t: Transport) => void
  private rejectT!: (e: Error) => void
  private dc?: RTCDataChannel

  constructor(iceServers: RTCIceServer[] = []) {
    this.transport = new Promise((ok, no) => { this.resolveT = ok; this.rejectT = no })
    this.transport.catch(() => {})
    this.pc = new RTCPeerConnection({ iceServers })
    this.pc.onconnectionstatechange = () => {
      const s = this.pc.connectionState
      if (s === 'failed') this.set('failed', 'Could not connect. Make sure both devices are on the same Wi-Fi and that no VPN or guest network separates them.')
      else if (s === 'disconnected' || s === 'closed') this.set('closed')
    }
    this.pc.ondatachannel = (e) => this.attach(e.channel)
  }
  private set(s: PairState, why?: string) {
    if (this.state === s) return
    this.state = s
    if (s === 'failed') this.rejectT(new Error(why ?? 'failed'))
    this.onstate?.(s, why)
  }
  private attach(dc: RTCDataChannel) {
    this.dc = dc
    const open = () => { this.set('open'); this.resolveT(dataChannelTransport(dc)) }
    if (dc.readyState === 'open') open(); else dc.onopen = open
    dc.addEventListener('close', () => this.set('closed'))
  }
  private async gathered(): Promise<void> {
    if (this.pc.iceGatheringState === 'complete') return
    await new Promise<void>((ok) => {
      const t = setTimeout(ok, 5000)
      this.pc.addEventListener('icegatheringstatechange', () => { if (this.pc.iceGatheringState === 'complete') { clearTimeout(t); ok() } })
    })
  }

  /** Device 1, step 1. Returns the text/QR payload to show. */
  async createOffer(): Promise<string> {
    this.set('offering')
    this.attach(this.pc.createDataChannel('snorelab', { ordered: true }))
    await this.pc.setLocalDescription(await this.pc.createOffer())
    await this.gathered()
    this.set('waiting-answer')
    return compactSdp(this.pc.localDescription!.sdp, 'offer')
  }
  /** Device 2, after scanning or pasting device 1's code. Returns the reply payload. */
  async acceptOffer(text: string): Promise<string> {
    this.set('answering')
    await this.pc.setRemoteDescription(expandSdp(text, 'offer'))
    await this.pc.setLocalDescription(await this.pc.createAnswer())
    await this.gathered()
    this.set('connecting')
    return compactSdp(this.pc.localDescription!.sdp, 'answer')
  }
  /** Device 1, step 2: the reply from device 2. */
  async acceptAnswer(text: string): Promise<void> {
    await this.pc.setRemoteDescription(expandSdp(text, 'answer'))
    this.set('connecting')
  }
  close() { this.set('closed'); try { this.dc?.close(); this.pc.close() } catch { /* already closed */ } this.rejectT(new Error('closed')) }
}

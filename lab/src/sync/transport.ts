/** What the sync protocol needs from a connection. Implemented by a WebRTC data channel and by an in-memory pair for tests. */
export interface Transport {
  /** Resolves when the message is queued and the link has room again (backpressure). */
  send(data: string | Uint8Array): Promise<void>
  onmessage: ((data: string | Uint8Array) => void) | null
  onclose: (() => void) | null
  readonly isOpen: boolean
  close(): void
}

/** Two connected transports. Messages are delivered asynchronously, in order. */
export function memoryPair(): [Transport, Transport] {
  const make = (): Transport & { peer?: Transport; open: boolean } => ({
    open: true, onmessage: null, onclose: null,
    get isOpen() { return this.open },
    async send(d) {
      if (!this.open) throw new Error('closed')
      const copy = typeof d === 'string' ? d : d.slice()
      const p = this.peer as Transport
      await new Promise((r) => setTimeout(r, 0))
      if (this.open) p.onmessage?.(copy)
    },
    close() { if (!this.open) return; this.open = false; const p = this.peer as ReturnType<typeof make>; p.open = false; setTimeout(() => { this.onclose?.(); p.onclose?.() }, 0) },
  })
  const a = make(), b = make()
  a.peer = b; b.peer = a
  return [a, b]
}

export function dataChannelTransport(dc: RTCDataChannel): Transport {
  dc.binaryType = 'arraybuffer'
  dc.bufferedAmountLowThreshold = 256 * 1024
  const t: Transport = {
    onmessage: null, onclose: null,
    get isOpen() { return dc.readyState === 'open' },
    async send(d) {
      if (dc.readyState !== 'open') throw new Error('The connection is closed')
      if (dc.bufferedAmount > 1024 * 1024) {
        await new Promise<void>((ok, no) => {
          const done = () => { dc.removeEventListener('bufferedamountlow', done); dc.removeEventListener('close', fail); ok() }
          const fail = () => { dc.removeEventListener('bufferedamountlow', done); dc.removeEventListener('close', fail); no(new Error('The connection closed')) }
          dc.addEventListener('bufferedamountlow', done); dc.addEventListener('close', fail)
        })
      }
      dc.send(d as string & ArrayBufferView<ArrayBuffer>)
    },
    close() { dc.close() },
  }
  dc.onmessage = (e) => t.onmessage?.(typeof e.data === 'string' ? e.data : new Uint8Array(e.data as ArrayBuffer))
  dc.onclose = () => t.onclose?.()
  return t
}

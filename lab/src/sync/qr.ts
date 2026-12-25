import jsQR from 'jsqr'
import qrcode from 'qrcode-generator'

/** SVG markup for a QR code. Plain data, no network. */
export function qrSvg(text: string, cell = 4): string {
  const q = qrcode(0, 'L')
  q.addData(text, 'Byte')
  q.make()
  return q.createSvgTag({ cellSize: cell, margin: 2, scalable: true })
}

export interface Scanner { stop(): void }
/** Reads QR codes from the camera. Calls onText once per distinct code. Rejects if the camera is not available. */
export async function scanQr(video: HTMLVideoElement, onText: (t: string) => void): Promise<Scanner> {
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false })
  video.srcObject = stream
  video.setAttribute('playsinline', 'true')
  await video.play()
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  let stopped = false, last = ''
  const loop = () => {
    if (stopped) return
    if (video.readyState >= 2 && video.videoWidth) {
      const k = Math.min(1, 640 / video.videoWidth)
      canvas.width = Math.round(video.videoWidth * k); canvas.height = Math.round(video.videoHeight * k)
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
      const r = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' })
      if (r?.data && r.data !== last) { last = r.data; onText(r.data) }
    }
    setTimeout(loop, 120)
  }
  loop()
  return { stop() { stopped = true; stream.getTracks().forEach((t) => t.stop()); video.srcObject = null } }
}

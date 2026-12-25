import { useEffect, useRef, useState } from 'preact/hooks'
import { FRAME_MS, type FrameSet } from '../../dsp/frames'
import type { GateParams } from '../../types'
import type { GateResult } from '../../dsp/gate'
import { fmtClock } from '../kit'
import { clamp, clampView, centerOn, tToX, xToT, zoomAt, MIN_SPAN, type View } from './viewport'

interface Props { fs: FrameSet; gate: GateResult; params: GateParams; view: View; onView(v: View): void; lo: number; hi: number; height?: number }
const css = (el: Element, n: string) => getComputedStyle(el).getPropertyValue(n).trim() || '#888'

/** Whole-night level curve with the opening threshold, noise floor, and kept (green) and dropped (red) stretches. */
export function GatePlot({ fs, gate, params, view, onView, lo, hi, height = 170 }: Props) {
  const ref = useRef<HTMLCanvasElement>(null)
  const [w, setW] = useState(600)
  const drag = useRef<{ mode: 'move' | 'l' | 'r'; dx: number } | null>(null)
  const V = useRef(view); V.current = view
  useEffect(() => {
    const el = ref.current!
    const ro = new ResizeObserver(() => setW(Math.max(100, Math.floor(el.clientWidth))))
    ro.observe(el); setW(Math.max(100, Math.floor(el.clientWidth)))
    return () => ro.disconnect()
  }, [])
  useEffect(() => {
    const cv = ref.current!, dpr = devicePixelRatio || 1
    cv.width = Math.round(w * dpr); cv.height = Math.round(height * dpr)
    const g = cv.getContext('2d')!; g.scale(dpr, dpr)
    const full = { t0: lo, t1: hi }, span = hi - lo
    const accent = css(cv, '--accent'), muted = css(cv, '--muted'), danger = css(cv, '--danger'), ok = css(cv, '--ok'), card = css(cv, '--card'), fg = css(cv, '--fg')
    g.fillStyle = card; g.fillRect(0, 0, w, height)
    const top = 8, bot = height - 28, plotH = bot - top
    const mx = new Float32Array(w).fill(-Infinity), thr = new Float32Array(w).fill(-Infinity), kept = new Uint32Array(w), tot = new Uint32Array(w)
    for (const s of fs.segs) for (let i = 0; i < s.n; i++) {
      const x = Math.floor(((s.startMs + i * FRAME_MS - lo) / span) * w)
      if (x < 0 || x >= w) continue
      const f = s.from + i, v = fs.levels[f] / 10, o = gate.openAt[f] / 10
      if (v > mx[x]) mx[x] = v
      if (o > thr[x]) thr[x] = o
      tot[x]++; kept[x] += gate.keep[f]
    }
    const fin = Array.from(mx).filter(Number.isFinite).sort((a, b) => a - b)
    const loDb = Math.max(-110, (fin[Math.floor(fin.length * 0.01)] ?? -90) - 4), hiDb = Math.min(0, Math.max(fin[fin.length - 1] ?? -20, loDb + 20) + 2)
    const y = (db: number) => bot - clamp((db - loDb) / (hiDb - loDb), 0, 1) * plotH
    for (let x = 0; x < w; x++) {
      if (!tot[x]) continue
      if (kept[x] < tot[x] / 2) { g.fillStyle = danger; g.globalAlpha = 0.16; g.fillRect(x, top, 1, plotH) }
    }
    g.globalAlpha = 0.6; g.fillStyle = accent
    for (let x = 0; x < w; x++) if (Number.isFinite(mx[x])) g.fillRect(x, y(mx[x]), 1, bot - y(mx[x]))
    g.globalAlpha = 1
    g.strokeStyle = danger; g.lineWidth = 1.5; g.beginPath()
    let pen = false
    for (let x = 0; x < w; x++) { if (!Number.isFinite(thr[x])) { pen = false; continue } pen ? g.lineTo(x, y(thr[x])) : g.moveTo(x, y(thr[x])); pen = true }
    g.stroke()
    if (params.mode === 'relative') {
      g.strokeStyle = muted; g.lineWidth = 1; g.setLineDash([4, 3]); g.beginPath(); pen = false
      for (let x = 0; x < w; x++) { if (!Number.isFinite(thr[x])) { pen = false; continue } const yy = y(thr[x] - params.thresholdDb); pen ? g.lineTo(x, yy) : g.moveTo(x, yy); pen = true }
      g.stroke(); g.setLineDash([])
    }
    for (let x = 0; x < w; x++) if (tot[x]) { g.fillStyle = kept[x] * 2 >= tot[x] ? ok : danger; g.globalAlpha = 0.85; g.fillRect(x, bot + 4, 1, 8) }
    g.globalAlpha = 1
    g.fillStyle = muted; g.font = '10px system-ui'
    g.fillText(`${loDb.toFixed(0)} dB`, 3, bot - 2); g.fillText(`${hiDb.toFixed(0)} dB`, 3, top + 9)
    for (let x = 2; x < w - 40; x += 90) g.fillText(fmtClock(xToT(x, full, w)).slice(0, span > 20 * 60e3 ? 5 : 8), x, height - 4)
    g.fillStyle = ok; g.fillText('kept', w - 70, bot + 12); g.fillStyle = danger; g.fillText('dropped', w - 40, bot + 12)
    const x0 = tToX(view.t0, full, w), x1 = tToX(view.t1, full, w), vw = Math.max(3, x1 - x0)
    g.fillStyle = fg; g.globalAlpha = 0.06; g.fillRect(x0, 0, vw, height); g.globalAlpha = 1
    g.strokeStyle = fg; g.lineWidth = 2; g.strokeRect(x0 + 1, 1, vw - 2, height - 2)
  }, [fs, gate, params, view, w, height, lo, hi])

  const full = { t0: lo, t1: hi }
  const pos = (e: PointerEvent) => e.clientX - ref.current!.getBoundingClientRect().left
  const down = (e: PointerEvent) => {
    const x = pos(e), v = V.current, x0 = tToX(v.t0, full, w), x1 = tToX(v.t1, full, w), edge = e.pointerType === 'touch' ? 16 : 8
    ref.current!.setPointerCapture(e.pointerId)
    if (Math.abs(x - x0) < edge && x1 - x0 > 2 * edge) drag.current = { mode: 'l', dx: 0 }
    else if (Math.abs(x - x1) < edge && x1 - x0 > 2 * edge) drag.current = { mode: 'r', dx: 0 }
    else if (x > x0 && x < x1) drag.current = { mode: 'move', dx: x - x0 }
    else { drag.current = { mode: 'move', dx: (x1 - x0) / 2 }; onView(centerOn(v, xToT(x, full, w), lo, hi)) }
  }
  const move = (e: PointerEvent) => {
    const d = drag.current; if (!d) return
    const x = pos(e), v = V.current
    if (d.mode === 'move') { const t0 = xToT(x - d.dx, full, w); onView(clampView({ t0, t1: t0 + (v.t1 - v.t0) }, lo, hi)) }
    else if (d.mode === 'l') onView(clampView({ t0: Math.min(xToT(x, full, w), v.t1 - MIN_SPAN), t1: v.t1 }, lo, hi))
    else onView(clampView({ t0: v.t0, t1: Math.max(xToT(x, full, w), v.t0 + MIN_SPAN) }, lo, hi))
  }
  useEffect(() => {
    const el = ref.current!
    const wheel = (e: WheelEvent) => { e.preventDefault(); onView(zoomAt(V.current, xToT(e.clientX - el.getBoundingClientRect().left, full, w), Math.exp(e.deltaY * 0.002), lo, hi)) }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  })
  return <canvas ref={ref} class="strip lvlcanvas" style={{ height: height + 'px', width: '100%', display: 'block', touchAction: 'none' }} role="img"
    aria-label="Level curve with the silence threshold. Drag the outlined area to move the view." onPointerDown={down} onPointerMove={move} onPointerUp={() => (drag.current = null)} onPointerCancel={() => (drag.current = null)} />
}

import { useEffect, useRef, useState } from 'preact/hooks'
import type { Label, LabelClass, LevelRow, Night } from '../../types'
import { SAMPLE_RATE } from '../../types'
import { fmtClock } from '../kit'
import { centerOn, clamp, clampView, tToX, xToT, zoomAt, MIN_SPAN, type View } from './viewport'
import { classOf } from './model'

interface Props { night: Night; levels: LevelRow[]; labels: Label[]; classes: LabelClass[]; view: View; onView(v: View): void; onTap?(t: number): void; lo: number; hi: number; playhead?: number | null; height?: number }
const css = (el: Element, name: string) => getComputedStyle(el).getPropertyValue(name).trim() || '#888'

/** Gaps in the audio: before the first span, between spans and after the last. */
export function audioGaps(night: Night): [number, number][] {
  const out: [number, number][] = []
  let at = night.startMs
  for (const s of [...night.spans].sort((a, b) => a.startMs - b.startMs)) {
    if (s.startMs - at > 1500) out.push([at, s.startMs])
    at = Math.max(at, s.startMs + (s.samples / SAMPLE_RATE) * 1000)
  }
  if (night.endMs - at > 1500) out.push([at, night.endMs])
  return out
}

export function Overview({ night, levels, labels, classes, view, onView, onTap, lo, hi, playhead, height = 72 }: Props) {
  const ref = useRef<HTMLCanvasElement>(null)
  const [w, setW] = useState(600)
  const drag = useRef<{ mode: 'move' | 'l' | 'r'; dx: number; tap?: boolean; x?: number } | null>(null)
  const viewRef = useRef(view); viewRef.current = view
  useEffect(() => {
    const el = ref.current!
    const ro = new ResizeObserver(() => setW(Math.max(100, Math.floor(el.clientWidth))))
    ro.observe(el); setW(Math.max(100, Math.floor(el.clientWidth)))
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    const cv = ref.current!, dpr = devicePixelRatio || 1
    cv.width = Math.round(w * dpr); cv.height = Math.round(height * dpr)
    const g = cv.getContext('2d')!
    g.scale(dpr, dpr)
    const full: View = { t0: lo, t1: hi }
    const fg = css(cv, '--fg'), muted = css(cv, '--muted'), accent = css(cv, '--accent'), line = css(cv, '--line'), card = css(cv, '--card')
    g.fillStyle = card; g.fillRect(0, 0, w, height)
    const top = 12, bot = height - 12, plotH = bot - top, span = hi - lo
    // levels
    if (levels.length) {
      const rms = new Float32Array(w).fill(-Infinity), pk = new Float32Array(w).fill(-Infinity)
      let loDb = 0, hiDb = -200
      for (const r of levels) {
        const x = Math.floor(tToX(r.t - 500, full, w))
        if (x < 0 || x >= w) continue
        if (r.rms > rms[x]) rms[x] = r.rms
        if (r.peak > pk[x]) pk[x] = r.peak
      }
      const sorted = Float32Array.from(rms.filter(Number.isFinite)).sort()
      loDb = sorted.length ? sorted[Math.floor(sorted.length * 0.02)] - 3 : -90
      for (const v of pk) if (v > hiDb) hiDb = v
      hiDb = Math.max(hiDb, loDb + 20)
      const y = (db: number) => bot - clamp((db - loDb) / (hiDb - loDb), 0, 1) * plotH
      g.fillStyle = accent; g.globalAlpha = 0.55
      for (let x = 0; x < w; x++) if (Number.isFinite(rms[x])) g.fillRect(x, y(rms[x]), 1, bot - y(rms[x]))
      g.globalAlpha = 1; g.fillStyle = accent
      for (let x = 0; x < w; x++) if (Number.isFinite(pk[x])) g.fillRect(x, y(pk[x]), 1, 1)
    }
    // gaps
    g.save()
    for (const [a, b] of audioGaps(night)) {
      const x0 = tToX(a, full, w), x1 = tToX(b, full, w)
      g.fillStyle = card; g.globalAlpha = 0.85; g.fillRect(x0, top, Math.max(1, x1 - x0), plotH)
      g.globalAlpha = 1; g.strokeStyle = muted; g.lineWidth = 1
      g.beginPath(); g.rect(x0, top, Math.max(1, x1 - x0), plotH); g.clip()
      g.beginPath(); for (let x = x0 - plotH; x < x1; x += 5) { g.moveTo(x, bot); g.lineTo(x + plotH, top) } g.stroke()
      g.restore(); g.save()
    }
    g.restore()
    // labels: you and rules along the bottom, model suggestions along the top
    for (const l of labels) {
      const c = classOf(classes, l.cls).color, x0 = tToX(l.startMs, full, w), ww = Math.max(2, tToX(l.endMs, full, w) - x0)
      if (l.source === 'model') { g.strokeStyle = c; g.lineWidth = 1.5; g.strokeRect(x0 + 0.5, 1.5, ww, 7) }
      else { g.fillStyle = c; g.globalAlpha = l.negative ? 0.4 : 1; g.fillRect(x0, bot + 2, ww, 8) }
    }
    g.globalAlpha = 1
    // clock
    g.fillStyle = muted; g.font = '10px system-ui'; g.textBaseline = 'alphabetic'
    for (let x = 2; x < w - 40; x += 90) g.fillText(fmtClock(xToT(x, full, w)).slice(0, span > 20 * 60e3 ? 5 : 8), x, height - 1)
    g.fillStyle = line; g.fillRect(0, height - 0.5, w, 0.5)
    // viewport
    const x0 = tToX(view.t0, full, w), x1 = tToX(view.t1, full, w), vw = Math.max(3, x1 - x0)
    g.fillStyle = accent; g.globalAlpha = 0.18; g.fillRect(x0, 0, vw, height); g.globalAlpha = 1
    g.strokeStyle = accent; g.lineWidth = 2; g.strokeRect(x0 + 1, 1, vw - 2, height - 2)
    g.fillStyle = accent; g.fillRect(x0, height / 2 - 10, 4, 20); g.fillRect(x0 + vw - 4, height / 2 - 10, 4, 20)
    if (playhead != null) { const px = tToX(playhead, full, w); g.fillStyle = fg; g.fillRect(px - 1, 0, 2, height) }
  }, [w, height, levels, labels, classes, view, night, lo, hi, playhead])

  const full = { t0: lo, t1: hi }
  const pos = (e: PointerEvent) => { const r = ref.current!.getBoundingClientRect(); return e.clientX - r.left }
  const onDown = (e: PointerEvent) => {
    const x = pos(e), v = viewRef.current, x0 = tToX(v.t0, full, w), x1 = tToX(v.t1, full, w), edge = e.pointerType === 'touch' ? 16 : 9
    ref.current!.setPointerCapture(e.pointerId)
    if (Math.abs(x - x0) < edge && x1 - x0 > 2 * edge) drag.current = { mode: 'l', dx: 0 }
    else if (Math.abs(x - x1) < edge && x1 - x0 > 2 * edge) drag.current = { mode: 'r', dx: 0 }
    else if (x > x0 && x < x1) drag.current = { mode: 'move', dx: x - x0 }
    else { drag.current = { mode: 'move', dx: (x1 - x0) / 2 }; onView(centerOn(v, xToT(x, full, w), lo, hi)) }
    drag.current.tap = true; drag.current.x = x
  }
  const onUp = (e: PointerEvent) => {
    const d = drag.current; drag.current = null
    if (d?.tap) onTap?.(clamp(xToT(pos(e), full, w), lo, hi))
  }
  const onMove = (e: PointerEvent) => {
    const d = drag.current; if (!d) return
    const x = pos(e), v = viewRef.current
    if (d.tap && Math.abs(x - d.x!) < (e.pointerType === 'touch' ? 10 : 4)) return
    d.tap = false
    if (d.mode === 'move') { const t0 = xToT(x - d.dx, full, w); onView(clampView({ t0, t1: t0 + (v.t1 - v.t0) }, lo, hi)) }
    else if (d.mode === 'l') onView(clampView({ t0: Math.min(xToT(x, full, w), v.t1 - MIN_SPAN), t1: v.t1 }, lo, hi))
    else onView(clampView({ t0: v.t0, t1: Math.max(xToT(x, full, w), v.t0 + MIN_SPAN) }, lo, hi))
  }
  useEffect(() => {
    const el = ref.current!
    const wheel = (e: WheelEvent) => { e.preventDefault(); onView(zoomAt(viewRef.current, xToT(e.clientX - el.getBoundingClientRect().left, full, w), Math.exp(e.deltaY * 0.002), lo, hi)) }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  })
  return <canvas ref={ref} class="strip lvlcanvas" style={{ height: height + 'px', width: '100%', display: 'block', touchAction: 'none', cursor: 'ew-resize' }}
    role="img" aria-label="Night overview. Drag the highlighted area to move the view." onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={() => (drag.current = null)} />
}

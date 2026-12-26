import { useEffect, useRef, useState } from 'preact/hooks'
import { readPcm } from '../../core/audio'
import { autoRange, fracOfFreq, freqAt, paint, qToDb, tileSpec, tilesFor, type SpecParams } from '../../dsp/spectrogram'
import { keyString, type Tile, type TileEngine, type TileKey } from '../../dsp/tiles'
import type { Label, LabelClass, LevelRow, Night } from '../../types'
import { fmtClock, toast } from '../kit'
import { audioGaps } from './Overview'
import { classOf, sourceName, visible, type DisplaySettings, type Layers, type Scores, type Sel, type Tool } from './model'
import { dragLabel } from './labelops'
import { clamp, clampView, freqTicks, MIN_SPAN, timeTicks, tToX, xToT, zoomAt, panBy, type View } from './viewport'

export const MAX_SPEC_MS = 40 * 60e3
const AXIS_H = 18, LANE_H = 18

export interface WbProps {
  night: Night; levels: LevelRow[]; engine: TileEngine
  view: View; setView(v: View): void; lo: number; hi: number
  labels: Label[]; classes: LabelClass[]; layers: Layers
  display: DisplaySettings; setDisplay(p: Partial<DisplaySettings>): void
  scores?: Scores
  sel: Sel | null; setSel(s: Sel | null): void
  selLabel: string | null; setSelLabel(id: string | null): void
  cursor: number | null; setCursor(t: number | null): void
  tool: Tool; getPlayhead(): number | null; playing: boolean; follow: boolean
  onEdit(before: Label, after: Label): void
  /** A tap or click at a time. Return true to keep the current selection. */
  onTap?(t: number): boolean
  /** Wall-clock ranges drawn as shaded (for example audio the silence gate would drop). */
  shade?: [number, number][]
  noLanes?: boolean
}

const painted = new Map<string, HTMLCanvasElement>()
const patterns = new Map<string, CanvasPattern>()
function pattern(g: CanvasRenderingContext2D, color: string, kind: 'diag' | 'cross'): CanvasPattern {
  const k = color + kind
  let p = patterns.get(k)
  if (p) return p
  const c = document.createElement('canvas'); c.width = c.height = 8
  const x = c.getContext('2d')!
  x.strokeStyle = color; x.lineWidth = 1.5
  x.beginPath(); x.moveTo(0, 8); x.lineTo(8, 0); x.moveTo(-2, 2); x.lineTo(2, -2); x.moveTo(6, 10); x.lineTo(10, 6)
  if (kind === 'cross') { x.moveTo(0, 0); x.lineTo(8, 8); x.moveTo(-2, 6); x.lineTo(2, 10); x.moveTo(6, -2); x.lineTo(10, 2) }
  x.stroke()
  p = g.createPattern(c, 'repeat')!
  patterns.set(k, p)
  return p
}

/** Draws one label as a band (over the spectrogram) or a lane bar. User = solid, model = hatched and dashed, rule = dashed outline. */
function shape(g: CanvasRenderingContext2D, x: number, w: number, y: number, h: number, l: Label, color: string, op: number, lane: boolean, selected: boolean) {
  g.save()
  g.beginPath(); g.rect(x, y, w, h); g.clip()
  if (l.negative) {
    g.globalAlpha = (lane ? 0.9 : 0.6) * op; g.fillStyle = pattern(g, color, 'cross'); g.fillRect(x, y, w, h)
  } else if (l.source === 'user') {
    g.globalAlpha = (lane ? 0.85 : 0.24) * op; g.fillStyle = color; g.fillRect(x, y, w, h)
    if (!lane) { g.globalAlpha = 0.95 * op; g.fillRect(x, y, w, 5) }
  } else if (l.source === 'model') {
    g.globalAlpha = (lane ? 0.9 : 0.55) * op; g.fillStyle = pattern(g, color, 'diag'); g.fillRect(x, y, w, h)
  } else {
    g.globalAlpha = (lane ? 0.35 : 0.14) * op; g.fillStyle = color; g.fillRect(x, y, w, h)
  }
  g.globalAlpha = op; g.strokeStyle = color; g.lineWidth = 1.5
  g.setLineDash(l.source === 'model' ? [4, 3] : l.source === 'rule' ? [9, 4] : [])
  g.strokeRect(x + 0.75, y + 0.75, Math.max(0, w - 1.5), h - 1.5)
  g.restore()
  if (selected) {
    g.save(); g.strokeStyle = '#fff'; g.lineWidth = 2; g.strokeRect(x, y, w, h)
    g.strokeStyle = '#000'; g.lineWidth = 1; g.strokeRect(x - 1, y - 1, w + 2, h + 2)
    g.fillStyle = '#fff'; g.strokeStyle = '#000'
    for (const hx of [x - 4, x + w - 4]) { g.fillRect(hx, y + h / 2 - 8, 8, 16); g.strokeRect(hx, y + h / 2 - 8, 8, 16) }
    g.restore()
  }
}

type G =
  | { k: 'pan'; x0: number; v0: View; far: boolean }
  | { k: 'sel'; anchor: number; x0: number; moved: boolean }
  | { k: 'label'; mode: 'start' | 'end' | 'move'; orig: Label; prev: Label; t0: number; x0: number; moved: boolean }
  | { k: 'pinch'; d0: number; v0: View; anchor: number }

export function Workbench(p: WbProps) {
  const box = useRef<HTMLDivElement>(null)
  const specRef = useRef<HTMLCanvasElement>(null), scoreRef = useRef<HTMLCanvasElement>(null), overRef = useRef<HTMLCanvasElement>(null)
  const [W, setW] = useState(600)
  const [hover, setHover] = useState('')
  const P = useRef(p); P.current = p
  const gest = useRef<G | null>(null)
  const pts = useRef(new Map<number, { x: number; y: number }>())
  const snap = useRef<{ cv: HTMLCanvasElement; view: View; sig: string } | null>(null)
  const lastAuto = useRef('')
  const spaceDown = useRef(false)
  const [tick, setTick] = useState(0)
  const redraw = () => setTick((n) => n + 1)

  const ML = W < 520 ? 38 : 92
  const specH = p.display.height || (W < 520 ? 230 : clamp(Math.round(innerHeight * 0.42), 260, 460))
  const plotH = specH - AXIS_H
  const lanes = p.noLanes ? [] : p.classes.filter((c) => !p.layers.hidden.includes(c.id))
  const scoreH = !p.scores || p.layers.scores === 'off' ? 0 : p.layers.scores === 'heat' ? p.scores.series.length * 9 + 6 : 72
  const lanesH = lanes.length ? lanes.length * LANE_H + 4 : 0
  const totalH = specH + scoreH + lanesH
  const plotW = Math.max(10, W - ML)
  const dpr = devicePixelRatio || 1
  const vis = visible(p.labels, p.layers)
  const longView = p.view.t1 - p.view.t0 > MAX_SPEC_MS

  useEffect(() => {
    const el = box.current!
    const ro = new ResizeObserver(() => setW(Math.max(200, Math.floor(el.clientWidth))))
    ro.observe(el); setW(Math.max(200, Math.floor(el.clientWidth)))
    return () => ro.disconnect()
  }, [])

  const sizeCanvas = (cv: HTMLCanvasElement, h: number) => {
    const wpx = Math.round(W * dpr), hpx = Math.round(h * dpr)
    if (cv.width !== wpx || cv.height !== hpx) { cv.width = wpx; cv.height = hpx }
    const g = cv.getContext('2d')!
    g.setTransform(dpr, 0, 0, dpr, 0, 0)
    return g
  }

  const specParams = (): { sp: SpecParams; spec: ReturnType<typeof tileSpec> } => {
    const d = P.current.display, v = P.current.view
    const spec = tileSpec((v.t1 - v.t0) / (plotW * dpr), d.fft, d.overlap)
    const rows = clamp(Math.ceil((plotH * dpr) / 128) * 128, 128, 512)
    return { spec, sp: { fft: d.fft, hop: spec.hop, scale: d.scale, fMin: d.fMin, fMax: d.fMax, rows } }
  }
  const keysFor = (): { keys: TileKey[]; sp: SpecParams } => {
    const { spec, sp } = specParams(), v = P.current.view, n = P.current.night
    const src = n.id + '@' + n.updatedAt
    return { sp, keys: tilesFor(v.t0, v.t1, n.startMs, spec.tileMs).map((index) => ({ src, spec, fft: sp.fft, scale: sp.scale, fMin: sp.fMin, fMax: sp.fMax, rows: sp.rows, index })) }
  }

  // ---------- spectrogram ----------
  useEffect(() => {
    const cv = specRef.current!, g = sizeCanvas(cv, specH)
    const { night, view, display: d, engine, levels } = P.current
    const css = getComputedStyle(cv)
    g.fillStyle = '#0b0d11'; g.fillRect(0, 0, W, specH)
    const full = { t0: view.t0, t1: view.t1 }
    let tilesReady = true
    if (longView) {
      g.fillStyle = '#9fb2c8'; g.font = '13px system-ui'
      g.fillText('Zoom in to see the spectrogram (under 40 minutes). Level history shown:', ML + 8, 20)
      const cols = new Float32Array(Math.ceil(plotW)).fill(-Infinity)
      for (const r of levels) { const x = Math.floor(tToX(r.t - 500, view, plotW)); if (x >= 0 && x < cols.length && r.rms > cols[x]) cols[x] = r.rms }
      const fin = Array.from(cols).filter(Number.isFinite).sort((a, b) => a - b)
      const loDb = (fin[Math.floor(fin.length * 0.02)] ?? -90) - 3, hiDb = Math.max(fin[fin.length - 1] ?? -20, loDb + 20)
      g.fillStyle = '#4fb39a'
      cols.forEach((v, x) => { if (Number.isFinite(v)) { const h = ((v - loDb) / (hiDb - loDb)) * (plotH - 30); g.fillRect(ML + x, plotH - h, 1, h) } })
    } else {
      const { keys, sp } = keysFor()
      engine.setWanted(keys)
      const sig = `${sp.fft}|${sp.scale}|${sp.fMin}|${sp.fMax}|${sp.rows}|${night.id}|${d.map}|${d.floorDb}|${d.ceilDb}|${d.gainDb}`
      const old = snap.current
      g.save(); g.beginPath(); g.rect(ML, 0, plotW, plotH); g.clip()
      if (old && old.sig === sig) {
        const x0 = tToX(old.view.t0, view, plotW) + ML, x1 = tToX(old.view.t1, view, plotW) + ML
        g.drawImage(old.cv, ML * dpr, 0, plotW * dpr, plotH * dpr, x0, 0, x1 - x0, plotH)
      }
      const ready: Tile[] = []
      for (const k of keys) {
        const t = engine.peek(k)
        if (!t) {
          tilesReady = false
          engine.get(k, sp, night.startMs, (a, b) => readPcm(night, a, b)).then((r) => { if (r) redraw() })
          continue
        }
        ready.push(t)
        const pk = keyString(k) + '|' + sig
        let c = painted.get(pk)
        if (!c) {
          c = document.createElement('canvas'); c.width = t.cols; c.height = t.rows
          const img = new ImageData(paint(t.q, t.cols, t.rows, { floorDb: d.floorDb, ceilDb: d.ceilDb, gainDb: d.gainDb, map: d.map }) as Uint8ClampedArray<ArrayBuffer>, t.cols, t.rows)
          c.getContext('2d')!.putImageData(img, 0, 0)
          painted.set(pk, c)
          while (painted.size > 240) painted.delete(painted.keys().next().value as string)
        }
        const x0 = tToX(t.t0, view, plotW) + ML, x1 = tToX(t.t0 + t.spanMs, view, plotW) + ML
        g.imageSmoothingEnabled = true
        g.drawImage(c, 0, 0, t.cols, t.rows, x0, 0, x1 - x0 + 0.5, plotH)
      }
      g.restore()
      if (tilesReady && d.auto) {
        const key = keys.map(keyString).join(',')
        if (lastAuto.current !== key + d.gainDb) {
          lastAuto.current = key + d.gainDb
          const r = autoRange(ready.map((t) => t.q))
          if (r && (Math.abs(r.floorDb - d.floorDb - 0) > 1 || Math.abs(r.ceilDb - d.ceilDb) > 1)) P.current.setDisplay({ floorDb: r.floorDb - d.gainDb, ceilDb: r.ceilDb - d.gainDb })
        }
      }
    }
    // gaps
    g.save(); g.beginPath(); g.rect(ML, 0, plotW, plotH); g.clip()
    for (const [a, b] of audioGaps(night)) {
      if (b < view.t0 || a > view.t1) continue
      const x0 = tToX(a, view, plotW) + ML, x1 = tToX(b, view, plotW) + ML
      g.fillStyle = 'rgba(8,10,14,0.88)'; g.fillRect(x0, 0, x1 - x0, plotH)
      g.strokeStyle = 'rgba(160,170,185,0.35)'; g.lineWidth = 1; g.beginPath()
      for (let x = x0 - plotH; x < x1; x += 12) { g.moveTo(x, plotH); g.lineTo(x + plotH, 0) }
      g.stroke()
      if (x1 - x0 > 60) { g.fillStyle = '#9aa5b4'; g.font = '11px system-ui'; g.fillText('no audio', x0 + 6, 28) }
    }
    g.restore()
    // axes
    g.fillStyle = '#0b0d11'; g.fillRect(0, 0, ML, specH); g.fillRect(0, plotH, W, AXIS_H)
    g.font = '10.5px system-ui'; g.fillStyle = '#c4ccd8'; g.strokeStyle = 'rgba(255,255,255,0.18)'; g.lineWidth = 1
    for (const f of freqTicks(d.scale, d.fMin, d.fMax)) {
      const y = Math.round(plotH * (1 - fracOfFreq(f, d))) + 0.5
      if (y < 6 || y > plotH - 4) continue
      g.beginPath(); g.moveTo(ML - 4, y); g.lineTo(ML, y); g.stroke()
      g.textAlign = 'right'; g.fillText(f >= 1000 ? f / 1000 + 'k' : String(f), ML - 6, y + 3)
    }
    const step = timeTicks(view, plotW / 80)
    g.textAlign = 'left'
    for (const t of step) {
      const x = Math.round(tToX(t.t, view, plotW)) + ML + 0.5
      g.beginPath(); g.moveTo(x, plotH); g.lineTo(x, plotH + 4); g.stroke()
      const ms = step.length > 1 && step[1].t - step[0].t < 1000
      if (x < W - 50) g.fillText(fmtClock(t.t, ms ? 3 : 0), x + 3, plotH + 13)
    }
    void full; void css
    if (!longView && tilesReady) snap.current = { cv: (() => { const s = document.createElement('canvas'); s.width = cv.width; s.height = Math.round(plotH * dpr); s.getContext('2d')!.drawImage(cv, 0, 0); return s })(), view: { ...view }, sig: `${d.fft}|${d.scale}|${d.fMin}|${d.fMax}|${specParams().sp.rows}|${night.id}|${d.map}|${d.floorDb}|${d.ceilDb}|${d.gainDb}` }
  }, [W, specH, p.view, p.display, p.night, tick, longView])

  // ---------- scores ----------
  useEffect(() => {
    const cv = scoreRef.current
    if (!cv || !scoreH || !p.scores) return
    const g = sizeCanvas(cv, scoreH), sc = p.scores, v = p.view
    g.fillStyle = '#0b0d11'; g.fillRect(0, 0, W, scoreH)
    const css = '10px system-ui'
    sc.series.forEach((s, si) => {
      const rowH = p.layers.scores === 'heat' ? 9 : scoreH - 6
      const y0 = p.layers.scores === 'heat' ? 3 + si * 9 : 3
      const px = new Float32Array(Math.ceil(plotW)).fill(-1)
      for (let i = 0; i < sc.startMs.length; i++) {
        const a = sc.startMs[i], b = a + sc.winMs
        if (b < v.t0) continue
        if (a > v.t1) break
        const xa = Math.max(0, Math.floor(tToX(a, v, plotW))), xb = Math.min(px.length - 1, Math.ceil(tToX(b, v, plotW)))
        for (let x = xa; x <= xb; x++) if (s.p[i] > px[x]) px[x] = s.p[i]
      }
      g.fillStyle = s.color; g.strokeStyle = s.color
      if (p.layers.scores === 'heat') {
        for (let x = 0; x < px.length; x++) if (px[x] >= 0) { g.globalAlpha = 0.12 + 0.88 * px[x]; g.fillRect(ML + x, y0, 1, rowH - 1) }
        g.globalAlpha = 1
        g.fillStyle = s.color; g.font = css; g.textAlign = 'right'; g.fillText(s.name.slice(0, W < 520 ? 4 : 14), ML - 3, y0 + 8)
        if (s.thr != null) for (let x = 0; x < px.length; x++) if (px[x] >= s.thr) { g.fillStyle = '#fff'; g.fillRect(ML + x, y0 + rowH - 2, 1, 1) }
      } else {
        g.globalAlpha = 0.9; g.lineWidth = 1.5; g.beginPath()
        let pen = false
        for (let x = 0; x < px.length; x++) {
          if (px[x] < 0) { pen = false; continue }
          const y = y0 + rowH * (1 - px[x])
          pen ? g.lineTo(ML + x, y) : g.moveTo(ML + x, y); pen = true
        }
        g.stroke(); g.globalAlpha = 1
        if (s.thr != null) { g.setLineDash([3, 3]); g.globalAlpha = 0.5; const y = y0 + rowH * (1 - s.thr); g.beginPath(); g.moveTo(ML, y); g.lineTo(W, y); g.stroke(); g.setLineDash([]); g.globalAlpha = 1 }
      }
    })
    if (p.layers.scores === 'lines') {
      g.font = '10px system-ui'; g.textAlign = 'right'; g.fillStyle = '#c4ccd8'
      sc.series.forEach((s, i) => { g.fillStyle = s.color; g.fillText(s.name.slice(0, W < 520 ? 4 : 14), ML - 3, 12 + i * 11) })
    }
    g.fillStyle = 'rgba(255,255,255,0.12)'; g.fillRect(0, 0, W, 1)
  }, [W, scoreH, p.scores, p.layers.scores, p.view])

  // ---------- overlay: labels, lanes, selection, cursor, playhead ----------
  const drawOverlay = () => {
    const cv = overRef.current; if (!cv) return
    const q = P.current, g = sizeCanvas(cv, totalH), v = q.view
    g.clearRect(0, 0, W, totalH)
    const X = (t: number) => tToX(t, v, plotW) + ML
    const laneY = (i: number) => specH + scoreH + 2 + i * LANE_H
    const lanesBg = specH + scoreH
    g.fillStyle = getComputedStyle(cv).getPropertyValue('--card'); g.fillRect(0, lanesBg, W, lanesH)
    g.fillStyle = getComputedStyle(cv).getPropertyValue('--line'); g.fillRect(0, lanesBg, W, 1)
    const fg = getComputedStyle(cv).getPropertyValue('--fg'), muted = getComputedStyle(cv).getPropertyValue('--muted')
    lanes.forEach((c, i) => {
      g.fillStyle = c.color; g.fillRect(2, laneY(i) + 3, 4, LANE_H - 6)
      g.fillStyle = muted; g.font = '10.5px system-ui'; g.textAlign = 'left'; g.fillText(c.name.slice(0, W < 520 ? 4 : 14), 9, laneY(i) + 12)
    })
    const op = q.layers.opacity
    for (const l0 of vis) {
      const l = gest.current?.k === 'label' && gest.current.orig.id === l0.id ? gest.current.prev : l0
      if (l.endMs < v.t0 || l.startMs > v.t1) continue
      const c = classOf(q.classes, l.cls), x0 = X(l.startMs), w = Math.max(3, X(l.endMs) - x0), sel = q.selLabel === l.id
      shape(g, x0, w, 0, plotH, l, c.color, op, false, sel)
      if (w > 46) {
        g.save(); g.beginPath(); g.rect(x0, 0, w, plotH); g.clip()
        g.font = '600 11px system-ui'; g.textAlign = 'left'
        const txt = (l.negative ? 'not ' : '') + c.name + (l.source === 'model' && l.score != null ? ' ' + Math.round(l.score * 100) + '%' : '')
        g.fillStyle = 'rgba(0,0,0,0.6)'; g.fillRect(x0 + 3, 7, g.measureText(txt).width + 6, 15)
        g.fillStyle = '#fff'; g.fillText(txt, x0 + 6, 18)
        g.restore()
      }
      const li = lanes.findIndex((x) => x.id === l.cls)
      if (li >= 0) shape(g, x0, w, laneY(li), LANE_H - 2, l, c.color, op, true, sel)
    }
    if (q.shade) {
      g.save(); g.beginPath(); g.rect(ML, 0, plotW, plotH); g.clip()
      for (const [a, b] of q.shade) {
        if (b < v.t0 || a > v.t1) continue
        const x0 = X(a), x1 = X(b)
        g.fillStyle = 'rgba(30,0,0,0.6)'; g.fillRect(x0, 0, x1 - x0, plotH)
        g.strokeStyle = 'rgba(255,90,80,0.55)'; g.lineWidth = 1; g.beginPath()
        for (let x = x0 - plotH; x < x1; x += 10) { g.moveTo(x, plotH); g.lineTo(x + plotH, 0) }
        g.stroke()
        g.fillStyle = 'rgba(255,110,100,0.9)'; g.fillRect(x0, 0, Math.max(1, x1 - x0), 3)
      }
      g.restore()
    }
    // selection
    if (q.sel) {
      const a = X(Math.min(q.sel.a, q.sel.b)), b = X(Math.max(q.sel.a, q.sel.b))
      g.fillStyle = 'rgba(255,255,255,0.16)'; g.fillRect(a, 0, b - a, totalH)
      g.fillStyle = '#fff'; g.fillRect(a - 1, 0, 2, totalH); g.fillRect(b - 1, 0, 2, totalH)
      g.fillStyle = '#fff'; for (const x of [a, b]) g.fillRect(x - 4, plotH / 2 - 14, 8, 28)
      g.fillStyle = 'rgba(0,0,0,0.65)'; const txt = ((Math.abs(q.sel.b - q.sel.a)) / 1000).toFixed(Math.abs(q.sel.b - q.sel.a) < 10000 ? 2 : 1) + ' s'
      g.font = '600 11px system-ui'; g.textAlign = 'left'
      const tw = g.measureText(txt).width + 8, tx = clamp(a + 4, ML, W - tw - 2)
      g.fillRect(tx, plotH - 20, tw, 16); g.fillStyle = '#fff'; g.fillText(txt, tx + 4, plotH - 8)
    }
    if (q.cursor != null && q.cursor >= v.t0 && q.cursor <= v.t1) { g.fillStyle = 'rgba(120,200,255,0.9)'; g.fillRect(X(q.cursor) - 0.5, 0, 1, totalH) }
    const ph = q.getPlayhead()
    if (ph != null && ph >= v.t0 && ph <= v.t1) { g.fillStyle = '#ffffff'; g.fillRect(X(ph) - 1, 0, 2, totalH); g.fillStyle = fg; g.fillRect(X(ph) - 1, 0, 2, 0) }
  }
  useEffect(() => { drawOverlay() }, [W, totalH, p.view, p.labels, p.layers, p.sel, p.selLabel, p.cursor, p.classes, tick, p.display.height, p.shade])
  useEffect(() => {
    if (!p.playing) return
    let id = 0, attached = true, seen = P.current.view
    const loop = () => {
      const q = P.current, ph = q.getPlayhead()
      // Follow turns the page when the playhead runs out of view, but not after the user moved the view away from it.
      if (ph != null) {
        const inView = ph >= q.view.t0 && ph <= q.view.t1
        if (inView) attached = true
        else if (q.view.t0 !== seen.t0 || q.view.t1 !== seen.t1) attached = false
        seen = q.view
        const span = q.view.t1 - q.view.t0
        if (q.follow && attached && !inView && !gest.current) q.setView(clampView({ t0: ph - span * 0.2, t1: ph + span * 0.8 }, q.lo, q.hi))
      }
      drawOverlay(); id = requestAnimationFrame(loop)
    }
    id = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(id)
  }, [p.playing])

  // ---------- pointer handling ----------
  const posOf = (e: { clientX: number; clientY: number }) => { const r = overRef.current!.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top } }
  const tAt = (x: number) => xToT(x - ML, P.current.view, plotW)
  const labelAtT = (t: number, y: number): Label | undefined => {
    const q = P.current
    const laneIdx = y >= specH + scoreH ? Math.floor((y - specH - scoreH - 2) / LANE_H) : -1
    const cls = laneIdx >= 0 ? lanes[laneIdx]?.id : undefined
    if (laneIdx >= 0 && !cls) return undefined
    const pad = (6 / plotW) * (q.view.t1 - q.view.t0)
    const hits = visible(q.labels, q.layers).filter((l) => (!cls || l.cls === cls) && t >= l.startMs - pad && t <= l.endMs + pad)
    const rank = (l: Label) => (l.source === 'user' ? 0 : l.source === 'model' ? 1 : 2)
    return hits.sort((a, b) => rank(a) - rank(b) || a.endMs - a.startMs - (b.endMs - b.startMs))[0]
  }
  const edgeOf = (l: Label, x: number, touch: boolean): 'start' | 'end' | 'move' => {
    const q = P.current, ex = touch ? 14 : 7, x0 = tToX(l.startMs, q.view, plotW) + ML, x1 = tToX(l.endMs, q.view, plotW) + ML
    if (x1 - x0 < ex * 3) return 'move'
    return Math.abs(x - x0) < ex ? 'start' : Math.abs(x - x1) < ex ? 'end' : 'move'
  }
  const lockV = () => ({ lo: P.current.lo, hi: P.current.hi })

  const onDown = (e: PointerEvent) => {
    const q = P.current, { x, y } = posOf(e), el = overRef.current!
    el.setPointerCapture(e.pointerId)
    if (e.isPrimary) { pts.current.clear(); gest.current = null } // a lost pointerup must not turn the next drag into a pinch
    pts.current.set(e.pointerId, { x, y })
    if (pts.current.size === 2) {
      const [a, b] = [...pts.current.values()]
      gest.current = { k: 'pinch', d0: Math.max(20, Math.abs(a.x - b.x)), v0: { ...q.view }, anchor: tAt((a.x + b.x) / 2) }
      return
    }
    if (pts.current.size > 2) return
    const t = clamp(tAt(x), q.lo, q.hi), touch = e.pointerType === 'touch'
    const panning = e.button === 1 || e.button === 2 || spaceDown.current || q.tool === 'pan'
    if (x < ML && !panning) return
    // selection edge
    if (q.sel && !panning && y < specH + scoreH) {
      const a = tToX(Math.min(q.sel.a, q.sel.b), q.view, plotW) + ML, b = tToX(Math.max(q.sel.a, q.sel.b), q.view, plotW) + ML, ex = touch ? 16 : 7
      const lo = Math.min(q.sel.a, q.sel.b), hi = Math.max(q.sel.a, q.sel.b)
      if (Math.abs(x - a) < ex) { gest.current = { k: 'sel', anchor: hi, x0: x, moved: true }; return }
      if (Math.abs(x - b) < ex) { gest.current = { k: 'sel', anchor: lo, x0: x, moved: true }; return }
    }
    // label edit: lanes always, spectrogram only for the selected label
    const hit = labelAtT(t, y)
    const inLane = y >= specH + scoreH
    if (hit && !panning && (inLane || hit.id === q.selLabel)) {
      q.setSelLabel(hit.id); q.setSel(null)
      gest.current = { k: 'label', mode: edgeOf(hit, x, touch), orig: hit, prev: hit, t0: t, x0: x, moved: false }
      return
    }
    if (panning) { gest.current = { k: 'pan', x0: x, v0: { ...q.view }, far: false }; return }
    if (e.shiftKey && q.sel) { gest.current = { k: 'sel', anchor: Math.min(q.sel.a, q.sel.b) < t ? Math.min(q.sel.a, q.sel.b) : Math.max(q.sel.a, q.sel.b), x0: x, moved: true }; q.setSel({ a: gest.current.anchor, b: t }); return }
    gest.current = { k: 'sel', anchor: t, x0: x, moved: false }
  }

  const onMove = (e: PointerEvent) => {
    const q = P.current, { x, y } = posOf(e), el = overRef.current!
    if (pts.current.has(e.pointerId)) pts.current.set(e.pointerId, { x, y })
    const g = gest.current
    if (g?.k === 'pinch' && pts.current.size >= 2) {
      const [a, b] = [...pts.current.values()], d = Math.max(20, Math.abs(a.x - b.x)), cx = (a.x + b.x) / 2 - ML
      const span = clamp((g.v0.t1 - g.v0.t0) * (g.d0 / d), MIN_SPAN, q.hi - q.lo)
      q.setView(clampView({ t0: g.anchor - (cx / plotW) * span, t1: g.anchor + (1 - cx / plotW) * span }, q.lo, q.hi))
      return
    }
    const slop = e.pointerType === 'touch' ? 10 : 4
    if (g?.k === 'pan') {
      if (Math.abs(x - g.x0) > slop) g.far = true
      if (!g.far) return
      const dt = ((g.x0 - x) / plotW) * (g.v0.t1 - g.v0.t0)
      q.setView(clampView({ t0: g.v0.t0 + dt, t1: g.v0.t1 + dt }, q.lo, q.hi))
    } else if (g?.k === 'sel') {
      if (!g.moved && Math.abs(x - g.x0) > slop) g.moved = true
      if (g.moved) { q.setSel({ a: g.anchor, b: clamp(tAt(x), q.lo, q.hi) }); q.setSelLabel(null) }
    } else if (g?.k === 'label') {
      if (!g.moved && Math.abs(x - g.x0) > slop) g.moved = true
      if (g.moved) { g.prev = dragLabel(g.orig, g.mode, tAt(x) - g.t0, q.lo, q.hi); drawOverlay() }
    }
    // hover readout and cursor shape
    const t = tAt(x)
    let txt = ''
    if (x >= ML && x <= W && t >= q.view.t0 && t <= q.view.t1) {
      txt = fmtClock(t, 2)
      if (y < plotH && !longView) {
        const fr = 1 - y / plotH, f = freqAt(fr, q.display)
        txt += `   ${f >= 1000 ? (f / 1000).toFixed(2) + ' kHz' : Math.round(f) + ' Hz'}`
        const db = dbAt(t, fr)
        if (db != null) txt += `   ${db.toFixed(0)} dB`
      }
      const l = labelAtT(t, y)
      if (l) txt += `   ${l.negative ? 'not ' : ''}${classOf(q.classes, l.cls).name} (${sourceName[l.source]}${l.score != null ? ', ' + Math.round(l.score * 100) + '%' : ''})`
    }
    setHover(txt)
    if (!g) {
      const hit = labelAtT(t, y)
      const edge = hit && (y >= specH + scoreH || hit.id === q.selLabel) ? edgeOf(hit, x, false) : null
      el.style.cursor = edge === 'move' ? 'grab' : edge ? 'ew-resize' : q.tool === 'pan' ? 'grab' : 'crosshair'
    }
  }

  const dbAt = (t: number, frac: number): number | null => {
    const q = P.current, { keys } = keysFor()
    for (const k of keys) {
      const tile = q.engine.peek(k)
      if (tile && t >= tile.t0 && t < tile.t0 + tile.spanMs) {
        const c = Math.min(tile.cols - 1, Math.floor(((t - tile.t0) / tile.spanMs) * tile.cols)), r = Math.min(tile.rows - 1, Math.floor(frac * tile.rows))
        return qToDb(tile.q[c * tile.rows + r])
      }
    }
    return null
  }

  const onUp = (e: PointerEvent) => {
    const q = P.current, g = gest.current, cancelled = e.type === 'pointercancel'
    pts.current.delete(e.pointerId)
    if (g?.k === 'pinch') { if (pts.current.size < 2) gest.current = null; return }
    gest.current = null
    if (!g) return
    const { x, y } = posOf(e)
    if (g.k === 'sel' && !g.moved) {
      const t = clamp(tAt(x), q.lo, q.hi), hit = labelAtT(t, y)
      if (cancelled) return
      q.setCursor(t)
      const keep = q.onTap?.(t) ?? false
      if (!keep) q.setSel(null)
      q.setSelLabel(hit && !keep ? hit.id : null)
    } else if (g.k === 'sel' && q.sel && Math.abs(q.sel.b - q.sel.a) < 20) { q.setSel(null) }
    else if (g.k === 'sel') q.setCursor(Math.min(q.sel?.a ?? 0, q.sel?.b ?? 0) || null)
    if (g.k === 'label') {
      if (g.moved && (g.prev.startMs !== g.orig.startMs || g.prev.endMs !== g.orig.endMs)) q.onEdit(g.orig, g.prev)
      else if (!g.moved && !cancelled) { const t = clamp(tAt(x), q.lo, q.hi); q.setCursor(t); q.onTap?.(t) }
    }
    if (g.k === 'pan' && !cancelled) {
      if (!g.far) { const t = clamp(tAt(x), q.lo, q.hi); q.setCursor(t); q.onTap?.(t) }
      else if (g.v0.t1 - g.v0.t0 >= q.hi - q.lo - 1) toast('The whole night is already in view. Zoom in to pan.')
    }
    drawOverlay()
  }

  useEffect(() => {
    const el = overRef.current!
    const wheel = (e: WheelEvent) => {
      e.preventDefault()
      const q = P.current, { x } = posOf(e), { lo, hi } = lockV()
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        const d = (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) / plotW * (q.view.t1 - q.view.t0)
        q.setView(panBy(q.view, d, lo, hi))
      } else q.setView(zoomAt(q.view, tAt(x), Math.exp(e.deltaY * (e.ctrlKey ? 0.01 : 0.0016)), lo, hi))
    }
    const kd = (e: KeyboardEvent) => { if (e.code === 'Space' && (e.target as HTMLElement)?.tagName === 'BODY') spaceDown.current = false }
    const ctx = (e: Event) => e.preventDefault()
    el.addEventListener('wheel', wheel, { passive: false })
    el.addEventListener('contextmenu', ctx)
    addEventListener('keydown', kd)
    return () => { el.removeEventListener('wheel', wheel); el.removeEventListener('contextmenu', ctx); removeEventListener('keydown', kd) }
  }, [W])

  return (
    <div class="stack" style={{ gap: '4px' }}>
      <div class="plot" ref={box} style={{ height: totalH + 'px', background: 'var(--card)' }}>
        <canvas ref={specRef} style={{ height: specH + 'px' }} />
        {scoreH > 0 && <canvas ref={scoreRef} style={{ height: scoreH + 'px' }} />}
        <canvas ref={overRef} class="top" style={{ height: totalH + 'px', touchAction: 'none' }} tabIndex={0} aria-label="Spectrogram. Drag to select time, scroll to zoom."
          onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} onPointerLeave={() => !gest.current && setHover('')} />
      </div>
      <div class="readout mono small muted" aria-live="off">{hover || 'Move over the spectrogram for time, frequency and level.'}</div>
    </div>
  )
}

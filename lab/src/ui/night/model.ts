import type { Label, LabelClass } from '../../types'
import type { FreqScale, MapName } from '../../dsp/spectrogram'
import { loadJson, saveJson } from '../kit'

export interface DisplaySettings { fft: number; overlap: number; scale: FreqScale; fMin: number; fMax: number; map: MapName; gainDb: number; auto: boolean; floorDb: number; ceilDb: number; height: number }
export const DEFAULT_DISPLAY: DisplaySettings = { fft: 512, overlap: 0.875, scale: 'mel', fMin: 0, fMax: 8000, map: 'magma', gainDb: 0, auto: true, floorDb: -90, ceilDb: -20, height: 0 }
export interface Layers { user: boolean; model: boolean; rule: boolean; opacity: number; hidden: string[]; scores: 'heat' | 'lines' | 'off' }
export const DEFAULT_LAYERS: Layers = { user: true, model: true, rule: true, opacity: 0.8, hidden: [], scores: 'heat' }
export const loadDisplay = () => loadJson<DisplaySettings>('snorelab.display', DEFAULT_DISPLAY)
export const saveDisplay = (d: DisplaySettings) => saveJson('snorelab.display', d)
export const loadLayers = () => loadJson<Layers>('snorelab.layers', DEFAULT_LAYERS)
export const saveLayers = (l: Layers) => saveJson('snorelab.layers', l)

export interface Sel { a: number; b: number }
export interface ScoreSeries { name: string; color: string; p: ArrayLike<number>; thr?: number }
export interface Scores { startMs: ArrayLike<number>; winMs: number; series: ScoreSeries[]; source: string }
export type Tool = 'select' | 'pan'

export const classOf = (classes: LabelClass[], id: string): LabelClass => classes.find((c) => c.id === id) ?? { id, name: id, color: '#9aa5b1', key: '' }
export const visible = (labels: Label[], l: Layers): Label[] => labels.filter((x) => l[x.source] && !l.hidden.includes(x.cls))
export const sourceName = { user: 'You', model: 'Model', rule: 'Rule' } as const

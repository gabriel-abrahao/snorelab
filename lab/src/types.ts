/** Shared contracts. All times are unix milliseconds unless a name says otherwise. */
export const SAMPLE_RATE = 16000
export const WINDOW_SAMPLES = 15600 // YAMNet input, 0.975 s
export const HOP_SAMPLES = 7680 // 0.48 s

export interface NightFile { name: string; size: number }
/** A contiguous run of audio. Gaps between spans are pauses or dropped silence. */
export interface AudioSpan { file: string; offsetSamples: number; samples: number; startMs: number }
export interface Night {
  id: string // folder name, e.g. 2026-12-05_225151
  startMs: number
  endMs: number
  device: string
  /** 'native' = files stay in the Android app's folder and are read through the bridge. */
  origin: 'native' | 'stored'
  files: NightFile[]
  spans: AudioSpan[]
  note: string
  updatedAt: number
  deleted?: boolean
}
export interface LevelRow { t: number; rms: number; peak: number }

export type ClassId = string
export interface LabelClass { id: ClassId; name: string; color: string; key: string }
export interface Label {
  id: string
  nightId: string
  startMs: number
  endMs: number
  cls: ClassId
  /** Absent class = explicit negative ("this is NOT cls"). */
  negative?: boolean
  source: 'user' | 'model' | 'rule'
  score?: number
  modelId?: string
  updatedAt: number
  deleted?: boolean // tombstone, so deletions sync
}

/** Gain applied to each window before YAMNet. Bedroom audio is quiet; raw audio mostly scores as Silence. */
export interface Preprocess { targetRmsDb: number | null; maxGainDb: number }

/** Window i starts at startMs[i]. Matrices are row-major. */
export interface Analysis {
  nightId: string
  preprocess: Preprocess
  startMs: Float64Array
  rmsDb: Float32Array
  /** [n, YAMNET_KEEP.length] */
  scores: Float32Array
  /** [n, 1024] */
  embeddings: Float32Array
}

export interface Metrics {
  cls: ClassId; positives: number; negatives: number
  /** null when the validation data lacks positives or negatives. */
  precision: number | null; recall: number | null; f1: number | null; averagePrecision: number | null
}
export interface ModelBundle {
  id: string // sha-256 (hex) of weights + classes + preprocess
  name: string
  createdAt: number
  updatedAt: number
  backbone: 'yamnet-1'
  preprocess: Preprocess
  classes: ClassId[]
  mean: Float32Array // [1024] embedding standardisation
  std: Float32Array
  weights: Float32Array // [classes, 1024]
  bias: Float32Array // [classes]
  thresholds: number[]
  trainNights: string[]
  valNights: string[]
  /** 'by-night' is trustworthy; 'by-time' (single night, contiguous blocks) is optimistic. */
  split: 'by-night' | 'by-time' | 'none'
  metrics: Metrics[]
  deleted?: boolean
}

/** Levels are in dB. Same names and meaning in the Kotlin app. */
export interface GateParams {
  mode: 'relative' | 'absolute'
  thresholdDb: number // relative: dB above the rolling noise floor. absolute: dBFS
  hysteresisDb: number
  floorPercentile: number
  floorWindowS: number
  minActiveMs: number
  preRollS: number
  postRollS: number
  minGapS: number
}

export interface Settings {
  classes: LabelClass[]
  preprocess: Preprocess
  gate: GateParams
  activeModelId: string | null
  updatedAt: number
}

export interface Progress { done: number; total: number; note?: string }
export type OnProgress = (p: Progress) => void

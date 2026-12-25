import type { Analysis, Label, ModelBundle, Night, OnProgress, Preprocess } from '../types'

/** YAMNet classes stored per window, as indices into public/models/yamnet_classes.json. Package B may extend. */
export const YAMNET_KEEP: { index: number; name: string }[] = [
  { index: 38, name: 'Snoring' }, { index: 36, name: 'Breathing' }, { index: 39, name: 'Gasp' },
  { index: 41, name: 'Snort' }, { index: 42, name: 'Cough' }, { index: 0, name: 'Speech' }, { index: 494, name: 'Silence' },
]
export interface TrainOptions { name: string; classes: string[]; epochs: number; learningRate: number; l2: number; valNights: string[] | 'auto' }

/** Runs YAMNet over a night in workers and stores the result. */
export async function analyseNight(_n: Night, _p: Preprocess, _on?: OnProgress, _signal?: AbortSignal): Promise<Analysis> { throw new Error('package B') }
/** [n, model.classes.length] probabilities, row-major. */
export function applyModel(_m: ModelBundle, _a: Analysis): Float32Array { throw new Error('package B') }
export async function trainModel(_nights: Night[], _labels: Label[], _o: TrainOptions, _on?: OnProgress): Promise<ModelBundle> { throw new Error('package B') }
/** Merge windows above threshold into labels (source 'model'). With no model, uses YAMNet's own scores. */
export function suggestLabels(_a: Analysis, _m: ModelBundle | null): Label[] { throw new Error('package B') }

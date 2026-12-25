import type { Analysis, Label, LevelRow, ModelBundle, Night, Settings } from '../types'

/** Persistent data. IndexedDB for records, OPFS for files (IndexedDB blobs if OPFS is missing). */
export interface SyncChange { kind: 'night' | 'label' | 'model' | 'settings'; id: string }
export interface Store {
  nights(): Promise<Night[]> // newest first, without deleted ones; includes native nights
  night(id: string): Promise<Night | undefined>
  saveNight(n: Night): Promise<void>
  deleteNight(id: string): Promise<void>
  readFile(nightId: string, name: string): Promise<Blob>
  levels(nightId: string): Promise<LevelRow[]>
  labels(nightId?: string): Promise<Label[]> // without deleted ones
  putLabels(labels: Label[]): Promise<void> // sets updatedAt
  deleteLabels(ids: string[]): Promise<void>
  models(): Promise<ModelBundle[]>
  putModel(m: ModelBundle): Promise<void>
  deleteModel(id: string): Promise<void>
  settings(): Promise<Settings>
  saveSettings(patch: Partial<Settings>): Promise<Settings>
  analysis(nightId: string): Promise<Analysis | undefined>
  putAnalysis(a: Analysis): Promise<void>
  /** Called after any change, from this tab or another. Returns the unsubscribe function. */
  subscribe(fn: (c: SyncChange) => void): () => void
}
export const store: Store = null as unknown as Store // package A

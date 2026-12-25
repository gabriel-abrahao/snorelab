import type { Label, LabelClass } from '../../types'

export interface Edit { before?: Label; after?: Label }
export interface Cmd { items: Edit[]; name: string }
export interface Sink { putLabels(l: Label[]): Promise<void>; deleteLabels(ids: string[]): Promise<void> }

/** Undo and redo stacks of label edits. A command with only `after` is a creation, only `before` a deletion. */
export class History {
  private undos: Cmd[] = []
  private redos: Cmd[] = []
  push(c: Cmd): void { if (c.items.length) { this.undos.push(c); this.redos = []; if (this.undos.length > 200) this.undos.shift() } }
  get canUndo() { return this.undos.length > 0 }
  get canRedo() { return this.redos.length > 0 }
  async undo(s: Sink): Promise<string | null> { const c = this.undos.pop(); if (!c) return null; await apply(c, false, s); this.redos.push(c); return c.name }
  async redo(s: Sink): Promise<string | null> { const c = this.redos.pop(); if (!c) return null; await apply(c, true, s); this.undos.push(c); return c.name }
}
export async function apply(c: Cmd, forward: boolean, s: Sink): Promise<void> {
  const put: Label[] = [], del: string[] = []
  for (const e of c.items) {
    const to = forward ? e.after : e.before
    if (to) put.push({ ...to, deleted: false }); else del.push((e.before ?? e.after)!.id)
  }
  if (put.length) await s.putLabels(put)
  if (del.length) await s.deleteLabels(del)
}

export const uid = () => (globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2) + Date.now().toString(36))
export function newLabel(nightId: string, a: number, b: number, cls: string, negative = false): Label {
  return { id: uid(), nightId, startMs: Math.round(Math.min(a, b)), endMs: Math.round(Math.max(a, b)), cls, ...(negative ? { negative: true } : {}), source: 'user', updatedAt: Date.now() }
}
export const accepted = (l: Label): Label => ({ ...l, source: 'user', negative: undefined })
export const rejected = (l: Label): Label => ({ ...l, source: 'user', negative: true })
export const overlaps = (l: { startMs: number; endMs: number }, a: number, b: number) => l.endMs > a && l.startMs < b
export const inRange = (labels: Label[], a: number, b: number) => labels.filter((l) => overlaps(l, a, b))
export const byStart = (a: Label, b: Label) => a.startMs - b.startMs || a.endMs - b.endMs

export function classByKey(classes: LabelClass[], key: string): LabelClass | undefined {
  return key.length === 1 ? classes.find((c) => c.key.toLowerCase() === key.toLowerCase()) : undefined
}

/** Resize one edge or move a whole label, never shorter than minMs, never outside [lo, hi]. */
export function dragLabel(l: Label, mode: 'start' | 'end' | 'move', dt: number, lo: number, hi: number, minMs = 50): Label {
  let { startMs: a, endMs: b } = l
  if (mode === 'start') a = Math.min(b - minMs, Math.max(lo, a + dt))
  else if (mode === 'end') b = Math.max(a + minMs, Math.min(hi, b + dt))
  else { const d = Math.min(hi - b, Math.max(lo - a, dt)); a += d; b += d }
  return { ...l, startMs: Math.round(a), endMs: Math.round(b), updatedAt: Date.now() }
}

/** Neighbouring label by start time. `from` is the current focus (a label start or the cursor). */
export function neighbour(labels: Label[], from: number, dir: 1 | -1, pred: (l: Label) => boolean = () => true): Label | undefined {
  const sorted = labels.filter(pred).sort(byStart)
  if (dir > 0) return sorted.find((l) => l.startMs > from + 1)
  for (let i = sorted.length - 1; i >= 0; i--) if (sorted[i].startMs < from - 1) return sorted[i]
  return undefined
}

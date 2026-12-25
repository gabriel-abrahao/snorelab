import type { ClassId, LabelClass } from '../types'

/** What a label class means to the screening rules. Matched on the class id or name, so renamed classes keep working. */
export type Role = 'snoring' | 'breathing' | 'gasp' | 'snort' | 'cough' | 'speech' | 'apnea'
const PATTERNS: [Role, RegExp][] = [
  ['snoring', /snor|snore/i], ['breathing', /breath/i], ['gasp', /gasp/i], ['snort', /snort/i],
  ['cough', /cough/i], ['speech', /speech|talk|voice/i], ['apnea', /apn|pause/i],
]
export function roleOf(id: ClassId, name = ''): Role | null {
  for (const [r, re] of PATTERNS) if (re.test(id) || re.test(name)) return r
  return null
}
export function roleMap(classes: LabelClass[] | undefined, extra: ClassId[] = []): Map<ClassId, Role> {
  const m = new Map<ClassId, Role>()
  for (const c of classes ?? []) { const r = roleOf(c.id, c.name); if (r) m.set(c.id, r) }
  for (const id of extra) if (!m.has(id)) { const r = roleOf(id); if (r) m.set(id, r) }
  return m
}
/** The class id to use for a role: a matching class from the settings (also a combined one such as "Gasp / snort"), else the role name. */
export function classFor(role: Role, classes?: LabelClass[]): ClassId {
  const re = PATTERNS.find(([r]) => r === role)![1]
  return (classes?.find(c => roleOf(c.id, c.name) === role) ?? classes?.find(c => re.test(c.id) || re.test(c.name)))?.id ?? role
}

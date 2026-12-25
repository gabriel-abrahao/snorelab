import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { runGate } from '../src/dsp/gate'

const v = JSON.parse(readFileSync(new URL('../../shared/gate-vectors.json', import.meta.url), 'utf8'))
for (const c of v.cases) test(c.name, () => {
  const g = runGate(Int16Array.from(v.levels[c.levels]), c.params)
  const want = new Uint8Array(g.keep.length)
  for (const [a, b] of c.keep) want.fill(1, a, b)
  expect(g.keep).toEqual(want)
  expect(g.openAt.reduce((a: number, b: number) => a + b, 0)).toBe(c.openAtSum)
})

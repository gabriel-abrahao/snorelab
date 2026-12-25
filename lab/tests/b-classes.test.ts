import { expect, test } from 'vitest'
import { DEFAULT_CLASSES } from '../src/core/store'
import { YAMNET_KEEP } from '../src/ml/keep'
import { suggestLabels } from '../src/ml/suggest'
import type { Analysis } from '../src/types'

test('every suggestion uses a class from the settings, and gasp + snort become one label', () => {
  const n = 200, K = YAMNET_KEEP.length, scores = new Float32Array(n * K)
  YAMNET_KEEP.forEach((k, j) => { for (let i = 0; i < 6; i++) scores[(10 + i + (k.name === 'Gasp' || k.name === 'Snort' ? 0 : 20 * (j + 1))) * K + j] = 0.9 })
  const a: Analysis = { nightId: 'n', preprocess: { targetRmsDb: null, maxGainDb: 0 }, startMs: Float64Array.from({ length: n }, (_, i) => 1e12 + i * 480), rmsDb: new Float32Array(n), scores, embeddings: new Float32Array(0) }
  const got = suggestLabels(a, null, { classes: DEFAULT_CLASSES })
  const ids = new Set(DEFAULT_CLASSES.map((c) => c.id))
  expect(got.filter((l) => !ids.has(l.cls))).toEqual([])
  expect(got.filter((l) => l.cls === 'gasp')).toHaveLength(1)
  expect(got.map((l) => l.cls)).toContain('snore')
})

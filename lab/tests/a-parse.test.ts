import { describe, expect, it } from 'vitest'
import { oggOpusSamples, parseNight, parseLevels, levelsCsv, wavSamples } from '../src/core/parse'
import { encodeWav } from '../src/core/demo'
import { safePath, safeName } from '../src/core/util'
import { mem, ogg } from './a-helpers'

const T0 = 1796507512000
describe('ogg duration', () => {
  it('last granule minus pre-skip at 16 kHz', async () => {
    expect(await oggOpusSamples(new Blob([ogg(48000 * 10 + 312) as BlobPart]))).toBe(160000)
  })
  it('ignores a truncated last page and non-opus data', async () => {
    expect(await oggOpusSamples(new Blob([ogg(48000 * 3 + 312, 312, 60) as BlobPart]))).toBe(48000)
    expect(await oggOpusSamples(new Blob([new Uint8Array(100)]))).toBeNull()
  })
})
describe('wav duration', () => {
  it('reads the header', async () => { expect(await wavSamples(encodeWav(new Float32Array(8000)))).toBe(8000) })
})
describe('parseNight', () => {
  const session = JSON.stringify({ started_unix_ms: T0 - 400, device: 'Pixel' })
  it('uses index.csv runs; a run ends at the next row or the end of the file', async () => {
    const n = await parseNight('n1', mem({
      'seg_001.ogg': ogg(48000 * 20 + 312), 'seg_002.ogg': ogg(48000 * 10 + 312), 'session.json': session,
      'index.csv': `file,offset_samples,unix_ms\nseg_001.ogg,0,${T0}\nseg_001.ogg,160000,${T0 + 30000}\nseg_002.ogg,0,${T0 + 60000}\n`,
      'levels.csv': `unix_ms,rms_dbfs,peak_dbfs\n${T0 + 91000},-60,-50\n`,
    }))
    expect(n.spans).toEqual([
      { file: 'seg_001.ogg', offsetSamples: 0, samples: 160000, startMs: T0 },
      { file: 'seg_001.ogg', offsetSamples: 160000, samples: 160000, startMs: T0 + 30000 },
      { file: 'seg_002.ogg', offsetSamples: 0, samples: 160000, startMs: T0 + 60000 },
    ])
    expect(n.startMs).toBe(T0); expect(n.endMs).toBe(T0 + 91000); expect(n.device).toBe('Pixel'); expect(n.origin).toBe('stored')
  })
  it('falls back to segment_open events, then to the session start', async () => {
    const a = await parseNight('n2', mem({ 'seg_001.ogg': ogg(48000 + 312), 'events.log': `${T0 - 400},start\n${T0},segment_open seg_001.ogg\n`, 'session.json': session }))
    expect(a.spans[0]).toMatchObject({ startMs: T0, offsetSamples: 0, samples: 16000 })
    const b = await parseNight('n3', mem({ 'seg_001.ogg': ogg(48000 + 312), 'seg_002.ogg': ogg(96000 + 312), 'session.json': session }))
    expect(b.spans.map((s) => s.startMs)).toEqual([T0 - 400, T0 - 400 + 1000])
  })
  it('survives missing, empty and truncated files', async () => {
    const n = await parseNight('n4', mem({ 'seg_001.ogg': ogg(48000 * 2 + 312), 'session.json': '{"started_un', 'levels.csv': 'unix_ms,rms\n17965075128', 'events.log': '' }))
    expect(n.spans).toHaveLength(1)
    const e = await parseNight('n5', mem({}), { fallbackStartMs: T0 })
    expect(e.spans).toEqual([]); expect(e.startMs).toBe(T0)
  })
})
describe('levels and paths', () => {
  it('parses and skips junk', () => { expect(parseLevels(`unix_ms,a,b\n${T0},-70.5,-60\nbad\n${T0 + 1000},-71,-61`)).toHaveLength(2) })
  it('levelsCsv marks the end of each second', () => {
    const rows = levelsCsv(new Float32Array(32000).fill(0.1), T0).trim().split('\n')
    expect(rows[1].split(',')[0]).toBe(String(T0 + 1000)); expect(rows).toHaveLength(3)
  })
  it('rejects unsafe paths', () => {
    for (const p of ['../a', 'a/../b', '/etc/x', 'C:\\x', 'a\\..\\b', 'a/\u0000b']) expect(safePath(p)).toBeNull()
    expect(safePath('a\\b/./c')).toEqual(['a', 'b', 'c'])
    expect(safeName('seg_001.ogg')).toBe('seg_001.ogg'); expect(safeName('..')).toBeNull(); expect(safeName('a/b')).toBeNull(); expect(safeName('.hidden')).toBeNull()
  })
})

import type { Night } from '../types'

/** Decode one file to 16 kHz mono. Keeps a small LRU cache. */
export async function decodeFile(_night: Night, _file: string): Promise<Float32Array> { throw new Error('package A') }
/** PCM between two wall times; gaps between spans are filled with zeros. */
export async function readPcm(_night: Night, _startMs: number, _endMs: number): Promise<Float32Array> { throw new Error('package A') }

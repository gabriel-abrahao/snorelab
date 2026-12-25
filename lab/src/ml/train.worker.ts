/// <reference lib="webworker" />
import { trainBundle } from './train'
import type { TrainJob, TrainOut } from './train'

const post = (o: TrainOut) => (self as unknown as Worker).postMessage(o)
self.onmessage = async (e: MessageEvent<TrainJob>) => {
  try { post({ type: 'done', model: await trainBundle(e.data.analyses, e.data.labels, e.data.options, progress => post({ type: 'progress', progress })) }) }
  catch (err) { post({ type: 'error', message: (err as Error).message ?? String(err) }) }
}

import { frameLevels } from './gate'

self.onmessage = (e: MessageEvent<{ id: number; pcm: Float32Array }>) => {
  const levels = frameLevels(e.data.pcm)
  ;(self as unknown as Worker).postMessage({ id: e.data.id, levels }, [levels.buffer])
}

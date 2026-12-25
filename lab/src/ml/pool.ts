import type { InMsg, OutMsg } from './infer.worker'

type Result = Extract<OutMsg, { type: 'result' }>
type Job = { id: number; msg: InMsg & { type: 'run' }; transfer: Transferable[]; ok: (r: Result) => void; fail: (e: Error) => void }

export interface PoolInfo { backend: 'webgpu' | 'wasm'; workers: number; note?: string }

let decided: 'webgpu' | 'wasm' | null = null // the backend check runs once per page

export function suggestedWorkers(): number {
  const nav = navigator as Navigator & { deviceMemory?: number }
  const mem = nav.deviceMemory ?? 4
  const cores = nav.hardwareConcurrency ?? 2
  return Math.max(2, Math.min(mem <= 4 ? 2 : 4, cores - 1))
}

/** A few single-threaded ORT workers (wasm threads need cross-origin isolation), or one worker for WebGPU. */
export class InferencePool {
  private workers: Worker[] = []
  private idle: Worker[] = []
  private queue: Job[] = []
  private jobs = new Map<Worker, Job>()
  private nextId = 1
  info: PoolInfo = { backend: 'wasm', workers: 0 }
  private dead: Error | null = null

  async start(modelUrl: string, keep: number[], backend: 'auto' | 'webgpu' | 'wasm' = 'auto', workers = suggestedWorkers()): Promise<PoolInfo> {
    const first = this.spawn()
    const r = await this.init(first, { type: 'init', modelUrl, backend: decided ?? backend, keep })
    decided = r.backend
    this.info = { backend: r.backend, workers: 1, note: r.note }
    if (r.backend === 'wasm') {
      const more = Array.from({ length: workers - 1 }, () => this.spawn())
      await Promise.all(more.map(w => this.init(w, { type: 'init', modelUrl, backend: 'wasm', keep })))
      this.info.workers = workers
    }
    return this.info
  }

  private spawn(): Worker {
    const w = new Worker(new URL('./infer.worker.ts', import.meta.url), { type: 'module' })
    w.onerror = e => this.crash(new Error(e.message || 'Worker failed to start'))
    this.workers.push(w)
    return w
  }

  private init(w: Worker, msg: InMsg & { type: 'init' }): Promise<Extract<OutMsg, { type: 'ready' }>> {
    return new Promise((ok, fail) => {
      w.onmessage = (e: MessageEvent<OutMsg>) => {
        if (e.data.type === 'ready') { w.onmessage = ev => this.onMsg(w, ev.data); this.idle.push(w); ok(e.data) }
        else if (e.data.type === 'error') fail(new Error(e.data.message))
      }
      w.postMessage(msg)
    })
  }

  private onMsg(w: Worker, m: OutMsg) {
    const job = this.jobs.get(w)
    this.jobs.delete(w)
    if (job) { if (m.type === 'result') job.ok(m); else if (m.type === 'error') job.fail(new Error(m.message)) }
    this.idle.push(w)
    this.pump()
  }

  private pump() {
    while (this.idle.length && this.queue.length) {
      const w = this.idle.pop()!, job = this.queue.shift()!
      this.jobs.set(w, job)
      w.postMessage(job.msg, job.transfer)
    }
  }

  private crash(e: Error) {
    this.dead = e
    for (const j of [...this.queue, ...this.jobs.values()]) j.fail(e)
    this.queue = []; this.jobs.clear()
  }

  run(n: number, data: Float32Array, pre: Extract<InMsg, { type: 'run' }>['pre']): Promise<Result> {
    if (this.dead) return Promise.reject(this.dead)
    return new Promise((ok, fail) => {
      const id = this.nextId++
      this.queue.push({ id, msg: { type: 'run', id, n, data, pre }, transfer: [data.buffer], ok, fail })
      this.pump()
    })
  }

  get size() { return this.info.workers }
  close() { this.crash(new Error('Closed')); this.workers.forEach(w => w.terminate()); this.workers = []; this.idle = [] }
}

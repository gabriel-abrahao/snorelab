import type { NightFile } from '../types'

interface Bridge {
  saveBegin(name: string, mime: string): string
  saveChunk(token: string, base64: string): void
  saveEnd(token: string): void
  deleteNight(id: string): boolean
  version(): string
}
const bridge = (): Bridge | undefined => (globalThis as { SnoreLabNative?: Bridge }).SnoreLabNative
export const hasNative = () => !!bridge()
export const nativeVersion = () => { try { return bridge()?.version() } catch { return undefined } }

export interface NativeNight { id: string; files: NightFile[]; recording: boolean }
/** Nights in the Android app's folder. Empty off-device or on any error. */
export async function listNative(): Promise<NativeNight[]> {
  if (!bridge()) return []
  try {
    const r = await fetch('/native/nights.json', { cache: 'no-store' })
    if (!r.ok) return []
    const j = await r.json()
    return Array.isArray(j) ? j.filter((n) => n && typeof n.id === 'string' && Array.isArray(n.files)) : []
  } catch { return [] }
}
export async function nativeFile(id: string, name: string): Promise<Blob> {
  const r = await fetch(`/native/nights/${encodeURIComponent(id)}/${encodeURIComponent(name)}`)
  if (!r.ok) throw new Error(`Cannot read ${name} (${r.status})`)
  return r.blob()
}
export function nativeDelete(id: string): boolean {
  try { return !!bridge()?.deleteNight(id) } catch { return false }
}

const CHUNK = 192 * 1024 // multiple of 3, so every chunk is valid base64 on its own
function b64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

/** Save a file for the user: the Android save dialog in the app, a normal download elsewhere. */
export async function saveFile(name: string, blob: Blob): Promise<void> {
  const b = bridge()
  if (b) {
    const token = b.saveBegin(name, blob.type || 'application/octet-stream')
    if (!token) throw new Error('Could not start saving')
    for (let o = 0; o < blob.size; o += CHUNK) {
      b.saveChunk(token, b64(new Uint8Array(await blob.slice(o, o + CHUNK).arrayBuffer())))
      await new Promise((r) => setTimeout(r))
    }
    b.saveEnd(token)
    return
  }
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url; a.download = name; a.style.display = 'none'
  document.body.append(a); a.click(); a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

const p2 = (n: number) => String(n).padStart(2, '0')
export const fmtBytes = (b: number) => (b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : b >= 1e6 ? (b / 1e6).toFixed(1) + ' MB' : b >= 1e3 ? Math.round(b / 1e3) + ' kB' : b + ' B')
export function fmtDur(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60)
  return h ? `${h} h ${p2(m)} min` : m ? `${m} min ${p2(s % 60)} s` : `${s} s`
}
export function fmtDateTime(ms: number) {
  const d = new Date(ms)
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`
}
export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

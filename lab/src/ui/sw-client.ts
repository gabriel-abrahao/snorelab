import { toast } from './kit'

/** Registers the service worker. A new app version waits until the user reloads, so versions never mix. */
export async function registerSw(): Promise<void> {
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.type === 'update-ready') toast('A new version of openSnorelab is ready.', 'info', 60000, { label: 'Reload', run: () => navigator.serviceWorker.controller?.postMessage({ type: 'activate' }) })
    if (e.data?.type === 'reload') location.reload()
  })
  await navigator.serviceWorker.register('./sw.js')
  const reg = await navigator.serviceWorker.ready
  if (navigator.onLine) reg.active?.postMessage({ type: 'check' })
}

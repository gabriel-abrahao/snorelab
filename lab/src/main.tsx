import { render } from 'preact'
import { App } from './ui/App'
import { applyTheme, captureInstallPrompt } from './ui/kit'
import './ui/style.css'

applyTheme()
captureInstallPrompt()
render(<App />, document.getElementById('app')!)

// Service worker: offline use and share target. Not in the Android WebView, which serves the app itself.
if ('serviceWorker' in navigator && !('SnoreLabNative' in window) && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  import('./ui/sw-client').then((m) => m.registerSw()).catch(() => undefined)
}

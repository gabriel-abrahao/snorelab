/// <reference types="vitest/config" />
import preact from '@preact/preset-vite'
import { defineConfig, type Plugin } from 'vite'

// Bedroom audio must not leave the device: the built page may only talk to its own origin.
// (WebRTC sync is not covered by CSP; it connects only to the device you pair with.)
const csp = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob:; worker-src 'self' blob:; " +
  "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; " +
  "connect-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'self'"
const cspPlugin: Plugin = {
  name: 'csp', apply: 'build',
  transformIndexHtml: () => [{ tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: csp }, injectTo: 'head-prepend' }],
}

// Relative base: the same build runs on a sub-path (Pages) and inside the Android WebView.
export default defineConfig({
  base: './',
  plugins: [preact(), cspPlugin],
  worker: { format: 'es' },
  build: { target: 'es2022', assetsInlineLimit: 0, chunkSizeWarningLimit: 2000 },
  optimizeDeps: { exclude: ['onnxruntime-web'] },
  server: { fs: { allow: ['..'] } },
  test: { include: ['tests/**/*.test.ts'] },
})

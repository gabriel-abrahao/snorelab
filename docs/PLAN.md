# SnoreLab lab: plan and contracts

One browser app (`lab/`, Vite + TypeScript + Preact, static, no server) runs on the PC (Chrome/Edge)
and on the phone (inside the Android app's WebView, or the phone browser). The Kotlin app still records.
No audio, label or model ever goes to a third party. No CDN, analytics or remote fonts: bundle everything.

## Data flow
Kotlin recorder -> night folder -> lab (native bridge on the phone, zip/folder import on PC, or WebRTC sync)
-> YAMNet windows (scores + embeddings) -> labels by the user -> trained heads -> screening and trends.
Sync is symmetric: either side can send nights, labels, models and settings.

## Night folder
`seg_NNN.ogg|m4a`, `levels.csv` (unix_ms,rms_dbfs,peak_dbfs per second; unix_ms marks the END of the second;
always complete, even when audio is dropped), `events.log` (unix_ms,event), `session.json`, and new:
`index.csv` with header `file,offset_samples,unix_ms`: one row, flushed immediately, at the START of every
contiguous run of audio (each segment start, and each restart after dropped silence). offset_samples is the
16 kHz sample position in that file; unix_ms the wall time of that sample. A run ends at the next row of the
same file or at the end of the file. Without index.csv, use `segment_open <file>` events as run starts.

## Silence gate (identical in lab/src/dsp/gate.ts and Kotlin; shared/gate-vectors.json must pass in both)
Works on 100 ms frames (1600 samples) of RMS level in integer tenths of dBFS. See gate.ts for the definition.

## Work packages and file ownership
- A data+sync: `src/core/**`, `src/sync/**`, `src/ui/views/{Library,Sync}.tsx`
- B ml+screening: `src/ml/**`, `src/ui/views/{Train,Screening,Trends}.tsx`
- C shell+night+silence: `src/main.tsx`, `src/ui/*`, `src/dsp/{spectrogram,player}.ts`, `src/ui/views/{Night,Silence}.tsx`, `src/ui/style.css`
- D Android: `app/**`
- Lead: `src/types.ts`, `src/dsp/gate.ts`, `shared/**`, configs, CI, docs.
Contracts are `src/types.ts` plus the exported signatures of the stub files. Change them only through the lead.

## Not in this round
At-rest encryption, UMAP clustering, backbone fine-tuning, medical claims (screening hints only).

## Phone and install
- Inside the Kotlin app: "Open lab" shows the same build in a WebView at https://appassets.androidplatform.net/lab/index.html.
  Native bridge, GET, same origin: `/native/nights.json` -> `[{id, files:[{name,size}], recording:boolean}]`;
  `/native/nights/<id>/<file>` -> bytes. JS object `SnoreLabNative` (this origin only):
  `saveBegin(name,mime): string` (token), `saveChunk(token, base64)`, `saveEnd(token)` (opens the save dialog),
  `deleteNight(id): boolean` (native confirmation dialog first), `version(): string`.
- Installed from a website (PWA): manifest, service worker, offline use, `share_target` for the zip the Kotlin app
  shares. A PWA cannot read another app's private files; that is why the WebView version exists.
- Every view must work at 360 px width with touch, and on the desktop with mouse and keyboard.

## Spectrogram workbench (Night view)
Zoomable/pannable spectrogram, linear/mel scale, FFT size, dB range, colour map, gain, frequency limits;
labels as colour-coded translucent bands over the spectrogram plus lanes per class; model scores as curves or a
heat strip with thresholds; drag to select, tag with a button or key, resize/move/delete tags, undo, loop the selection,
high-pass/boost playback; jump to the next uncertain or untagged event.

# openSnorelab: project handoff (read this first in a new session)

Owner prefers short replies (low on tokens) and a cloud-first workflow: work should continue when the PC is off; the PC is used only when useful (adb, USB, local files). Never put the user's name/email in outside requests.

## Name and look
Shown as **openSnorelab** (a paid SnoreLab app exists). Package id, repo, web address, `Download/SnoreLab` and storage/cache names keep the old name on purpose: changing them would orphan recordings or break links. Look: coral `#ff6b4a`, plum `#2b1030`, sleeping face logo, Gabarito; while recording, dim red on black with Sometype Mono. Colours live in `lab/src/ui/style.css` and `app/src/main/res/values*/colors.xml`. CI artifact `screens` has pictures of the phone screens; `[screens]` in a commit message also prints them in the build log.

## Goal
Open-source, browser-runnable snoring monitor. Android phone records the night; a Windows desktop "lab" stores/tags/trains. Privacy matters (bedroom audio, possibly other people). Space on the phone is a concern.

## Decisions made
- **Phone recorder: native Android (Kotlin) foreground service**, not a PWA. A PWA needs the screen on (Chrome suspends the mic when locked) and cannot auto-start. Possible later: Capacitor shell so phone and desktop share one web UI, with the recorder as a plugin, plus a persistent device role (recorder / library / both) and a paired-device registry.
- **Record the whole night, compressed; run ML in the morning on the desktop** (not live on the phone). Optional dB-threshold silence gating at write time, but **always keep the per-second level timeline** (apnea = pauses between snores).
- Phone → desktop dump every 2-3 days. Sync plan: WebRTC data channel with QR + one-time code (PAKE), same TS code on both sides; fallback zip/USB. Desktop may serve the lab from http://localhost.
- **Encryption plan:** phone encrypts clips to the desktop's public key (write-only phone); desktop library uses envelope encryption (password → Argon2id → wraps data key; AES-GCM chunks); auto-lock.
- **ML plan:** YAMNet (Apache-2.0) frozen backbone + small trainable heads (multi-label sigmoid). YAMNet already knows Snoring/Breathing/Gasp/Snort/Cough/Speech, so it gives zero-shot pre-labels for the tagging UI. Apnea = second stage over the label timeline (rules first, small GRU/1D-CNN later); screening only, not diagnosis. Train/test split **by night** (adjacent windows leak). ONNX Runtime Web for inference (WASM-SIMD, WebGPU on desktop); heads trained in TS/WASM; ONNX as exchange format. Model bundles are content-addressed (backbone id, head weights, label map, thresholds, preprocessing, dataset manifest hash, metrics).
- Desktop storage: File System Access API folder (Chrome/Edge) + SQLite-WASM; `navigator.storage.persist()`.
- Tagging UI: night timeline + spectrogram, sort by uncertainty, keyboard-only tagging, range select, bulk accept, UMAP cluster labelling, editable ontology (breathing, snore, gasp/snort, cough, speech, movement, ambient, other, derived apnea pause).

## Estimates (order of magnitude, verify with benchmarks)
- Opus mono 16 kHz, 8 h night: 12 kbps 43 MB, **16 kbps 58 MB**, 24 kbps 86 MB; raw PCM ~920 MB. Gated (20-60% kept) 12-35 MB/night. 3 nights on phone ~175 MB; desktop ~21 GB/year continuous at 16 kbps (or ~2 GB + ~4-5 GB with "full for last 30 nights, then compacted").
- YAMNet (~70M MACs per 0.96 s window; 3.7 MB int8, ~15 MB fp32): phone CPU/WASM ~20-50 ms/window; laptop iGPU WebGPU ~3-8 ms (batched ~1 ms); a night is ~0.5-3 min on the desktop. Head training on cached embeddings: seconds to ~30 s. Full backbone fine-tune: ~0.5-2 min/epoch WebGPU, ~3-4 min/epoch WASM; not on the phone.

## What exists (repo gabriel-abrahao/snorelab, first built on `claude/snoring-monitor-app-design-47a7nq`, continued on `claude/wizardly-cori-uwlhnd`; use the branch your session names; no PR unless asked)
Minimal Android recorder in `app/` (applicationId `org.snorelab.recorder`, minSdk 30, targetSdk 35, Kotlin, no Compose, AGP 8.7.3, Kotlin 2.0.21, Gradle 8.9 wrapper):
- `RecorderService`: microphone foreground service, PARTIAL_WAKE_LOCK (14 h cap), `AudioRecord` source UNPROCESSED (fallback VOICE_RECOGNITION), 16 kHz mono, 100 ms reads; stops itself under 200 MB free; persistent notification with chronometer and **Pause/Resume + Stop** actions; pause closes the segment cleanly.
- `SegmentWriter`: MediaCodec Opus 16 kbps → MediaMuxer OGG, 15-minute segments (`seg_001.ogg`...); falls back to AAC-LC 24 kbps `.m4a` if Opus/Ogg is unavailable (logged in `events.log`).
- Per recording folder `Android/data/org.snorelab.recorder/files/nights/<yyyy-MM-dd_HHmmss>/`: segments, `levels.csv` (`unix_ms,rms_dbfs,peak_dbfs` per second), `events.log` (`unix_ms,event`), `session.json`.
- `Storage`: app folder by default, optional `Download/SnoreLab`; zips a night. `NightActivity`: segment playback (optional +20 dB boost), share/save zip. Not yet tested on a phone.
- `MainActivity`: bare control screen (start/pause/stop, live dBFS, battery-exemption button, list of recordings).
- CI: `.github/workflows/build.yml` builds a release APK on every push and refreshes the rolling prerelease `latest`: https://github.com/gabriel-abrahao/snorelab/releases/download/latest/snorelab.apk . First CI build succeeded (commit e451721, APK ~4.5 MB).
- Signing: shared key committed in `app/snorelab-shared.keystore` (password `android`, alias `snorelab`). MVP only: switch to a private CI-secret key before sharing the APK; switching requires an uninstall, so copy nights off first. `versionCode` = GitHub run number.
- Cloud sandbox cannot reach the Android SDK servers, so it cannot compile locally. Verify builds by pushing and reading the CI logs with `gh api repos/gabriel-abrahao/snorelab/actions/runs` (then jobs/logs). `gh pr`/GraphQL are refused; REST works.

## NOT verified on a real phone yet
Opus/Ogg muxing on the user's device, whether UNPROCESSED is used, notification buttons, overnight survival under Samsung/other battery managers, and `Android/data` visibility over USB. Plan: short screen-off test, then a full night; morning check of `events.log` (`mic_on source=UNPROCESSED`, no `opus_unavailable`/`error`, last line `stop`) and play a segment. Fix the recorder based on what the user reports.

## Lab (`lab/`, added in the second session; plan and contracts in `docs/PLAN.md`)
Vite + TypeScript + Preact, static, no server. Views: Library, Night (spectrogram workbench + tagging), Silence lab, Train, Screening, Trends, Sync.
- `cd lab && npm ci && npm test && npm run build`. CI copies `lab/dist` into `app/src/main/assets/lab`; the app's **Open lab** button shows it in a WebView with a bridge to the recordings (`/native/...`, `SnoreLabNative`).
- `[no release]` in a commit message builds in CI without replacing the public `latest` APK.
- Silence gate: `lab/src/dsp/gate.ts` is the definition; `gatefast.ts` and `SilenceGate.kt` must match `shared/gate-vectors.json`. Phone option is OFF by default; the user copies values by hand from the Silence lab.
- YAMNet converted by `tools/model/convert_yamnet.py` (front end inside the graph, matches TensorFlow to 1e-5). Bedroom audio is quiet: windows get gain to -25 dBFS (max +40 dB) before inference.
- Sync: WebRTC, no server, QR or pasted text. Deleting a night is local to a device on purpose (clearing the phone must never delete the PC copy).
- First real recording (Pixel 8, 14.5 min): Opus works, source VOICE_RECOGNITION, real rate 22 kbps (about 80 MB per 8 h). Never commit recordings: the repo is public.
- Not verified on a device: WebView lab, QR pairing over real Wi-Fi, a gated recording, a whole night with the screen off.
- PC version: https://gabriel-abrahao.github.io/snorelab/ , deployed by the `pages` job in `build.yml` on every push without `[no release]`.
- Not done: encryption at rest, device registry, UMAP.

## Remote Control / PC folder (unresolved)
The user's Windows PC (LT1238, Claude app 18.35363.2) lists a folder `snorelab-project` in Remote Control. In two cloud sessions `list_computer_folders` returned it under `cannot_be_used` / `not_available` with no reason (same for their other folders). Remote Control was toggled on after the first session was created; a session created later also did not work. Cause unknown; do not guess. In a new session: call `list_computer_folders` once; if the folder is under `folders` and online, call `request_computer_folder` (the user approves on the PC) and use it for `adb install`, `adb logcat` and pulling recordings; otherwise continue in the cloud. The user wants cloud-first sessions, not sessions running on the PC.

## Likely next steps (ask which)
1. Fix whatever the first real recording shows (send `events.log` + symptoms).
2. Optional silence gating (adaptive dB threshold relative to a rolling noise-floor percentile, with pre/post-roll) and a desktop "compact" job.
3. Desktop lab (web app): import nights, morning batch YAMNet, timeline, tagging, head training, model versions.
4. Encryption, WebRTC/QR sync, device registry, then apnea logic and a Capacitor shared UI.

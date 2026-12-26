# openSnorelab

Open-source snoring monitor in two parts: an **Android night recorder**, and a **lab** that runs in
the browser (PC) or inside the Android app, to listen, view spectrograms, tag, train a sound model,
look for breathing pauses and tune silence removal. Audio never leaves your devices.

Not a medical device: the screening view gives hints from sound only, not a diagnosis.

## Lab
Open it at https://gabriel-abrahao.github.io/snorelab/ (Chrome or Edge; it can be installed from there).
For development: `cd lab && npm ci && npm run dev`, or press **Open lab** in the Android app. See `docs/PLAN.md`.
Fonts: Gabarito and Sometype Mono (SIL Open Font License, see `docs/licenses`).
The sound model is Google's YAMNet (Apache-2.0), converted with `tools/model/convert_yamnet.py`.

## What the recorder does
- Foreground service with a persistent notification (**Pause/Resume** and **Stop** buttons), so it
  keeps recording with the screen off.
- Raw mic source (`UNPROCESSED` when the phone supports it, else `VOICE_RECOGNITION`), 16 kHz mono.
- Opus 16 kbps in Ogg (about 58 MB per 8 h), in 15-minute segments. Falls back to AAC `.m4a` if the
  phone has no Opus encoder (the `events.log` says so).
- One level row per second (`levels.csv`) so breathing pauses stay visible even if audio is
  later discarded.

## Where the files are
By default `Android/data/org.snorelab.recorder/files/nights/<yyyy-MM-dd_HHmmss>/`, which most phone
file managers hide. Tick **Save new recordings in Download/SnoreLab** to use a folder you can browse;
other apps with storage access can then read the audio. Existing recordings are not moved.

Tap a recording in the app to play its segments, or to export the whole night as a zip (**Share** or
**Save to**).

| file | content |
|---|---|
| `seg_001.ogg`, ... | audio segments (Opus) |
| `levels.csv` | `unix_ms,rms_dbfs,peak_dbfs`, one row per second |
| `events.log` | `unix_ms,event` (start, pause, resume, stop, errors) |
| `index.csv` | `file,offset_samples,unix_ms`, start of every continuous run of audio |
| `session.json` | device, audio source, bitrate, segment length |

Uninstalling the app deletes the files in the app folder (not those in Download), so export nights first.

## Getting the APK
Every push builds the APK on GitHub Actions and refreshes a rolling release. On the phone, open
`https://github.com/gabriel-abrahao/snorelab/releases/tag/latest`, download `snorelab.apk`, tap it,
allow "install unknown apps" for the browser when asked, and choose "Install anyway" if Play Protect
warns. Then open SnoreLab, tap **Allow unrestricted battery use**, and **Start recording**.

Signing: builds are signed with a shared key committed in `app/snorelab-shared.keystore` so each
build can update the previous one without losing data. It is not secret; do not distribute the APK
to others before switching to a private key.

## Build locally
Android Studio, or `./gradlew assembleRelease` with the Android SDK installed.

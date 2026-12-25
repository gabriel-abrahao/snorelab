# SnoreLab

Open-source snoring monitor. This first milestone is **only the Android night recorder**: it
records the whole night, compressed, so the audio can be analysed, tagged and used for model
training later (desktop lab to come).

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

package org.snorelab.recorder

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import org.json.JSONObject
import java.io.BufferedWriter
import java.io.File
import java.io.FileWriter
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.concurrent.thread
import kotlin.math.abs
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.sqrt

/**
 * Foreground service that records the microphone for as long as it runs.
 *
 * Output per recording, in <root>/<yyyy-MM-dd_HHmmss>/ (see [Storage] for the root):
 *   seg_001.ogg ...  audio segments (Opus 16 kbps; AAC .m4a fallback)
 *   levels.csv       one row per second: unix_ms, rms_dbfs, peak_dbfs
 *   events.log       start/pause/resume/stop/errors
 *   session.json     device + settings used (including the silence gate, or null)
 *   index.csv        file,offset_samples,unix_ms at the start of every contiguous run of audio
 */
class RecorderService : Service() {

    enum class State { IDLE, RECORDING, PAUSED }

    companion object {
        const val ACTION_START = "org.snorelab.recorder.action.START"
        const val ACTION_PAUSE = "org.snorelab.recorder.action.PAUSE"
        const val ACTION_RESUME = "org.snorelab.recorder.action.RESUME"
        const val ACTION_STOP = "org.snorelab.recorder.action.STOP"

        const val SAMPLE_RATE = 16000
        const val OPUS_BITRATE = 16000
        const val AAC_BITRATE = 24000
        const val SEGMENT_SECONDS = 900
        private const val MIN_FREE_BYTES = 200L * 1024 * 1024
        private const val CHANNEL_ID = "recording"
        private const val NOTIF_ID = 1

        @Volatile var state = State.IDLE
        @Volatile var sessionName = ""
        @Volatile var segmentIndex = 0
        @Volatile var lastDbfs = -120.0
        @Volatile var lastMessage: String? = null
        @Volatile var recordedMsBefore = 0L
        @Volatile var resumedAt = 0L

        fun elapsedMs(): Long = when (state) {
            State.RECORDING -> recordedMsBefore + (System.currentTimeMillis() - resumedAt)
            State.PAUSED -> recordedMsBefore
            State.IDLE -> 0L
        }
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private var recordThread: Thread? = null
    private var wakeLock: PowerManager.WakeLock? = null
    @Volatile private var stopRequested = false
    @Volatile private var pauseRequested = false

    // Per-recording state, used only by the recording thread.
    private var levelsWriter: BufferedWriter? = null
    private var eventsWriter: BufferedWriter? = null
    private var segNo = 0
    private var useOpus = true
    private var sourceName = ""
    private var indexWriter: BufferedWriter? = null
    private var gateParams: GateParams? = null // read once when the recording starts

    // Current microphone session (recording thread only).
    private var writer: SegmentWriter? = null
    private var samplesInSeg = 0L
    private var nextSample = 0L // sample (since mic start) that would continue the current run
    private var micStartMs = 0L

    override fun onCreate() {
        super.onCreate()
        val ch = NotificationChannel(CHANNEL_ID, "Recording", NotificationManager.IMPORTANCE_LOW)
        ch.description = "Shown while SnoreLab is recording"
        getSystemService(NotificationManager::class.java).createNotificationChannel(ch)
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> startRecording()
            ACTION_PAUSE -> setPaused(true)
            ACTION_RESUME -> setPaused(false)
            ACTION_STOP -> stopRecording()
        }
        if (state == State.IDLE) stopSelf()
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        stopRequested = true
        releaseWakeLock()
        super.onDestroy()
    }

    // ---- control -------------------------------------------------------------------------

    private fun startRecording() {
        if (state != State.IDLE) {
            // Already running; still satisfy the startForegroundService() contract.
            promote()
            return
        }
        val stamp = SimpleDateFormat("yyyy-MM-dd_HHmmss", Locale.US).format(Date())
        val (root, sharedFailed) = Storage.recordingRoot(this)
        val dir = File(root, stamp)
        dir.mkdirs()
        sessionName = stamp
        segmentIndex = 0
        lastDbfs = -120.0
        lastMessage = if (sharedFailed) "${Storage.SHARED_LABEL} is not writable; saving in the app folder." else null
        recordedMsBefore = 0L
        resumedAt = System.currentTimeMillis()
        stopRequested = false
        pauseRequested = false
        state = State.RECORDING
        if (!promote()) {
            state = State.IDLE
            return
        }
        val pm = getSystemService(PowerManager::class.java)
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "SnoreLab:recording").apply {
            setReferenceCounted(false)
            acquire(14L * 60 * 60 * 1000)
        }
        recordThread = thread(name = "snorelab-record") { runRecording(dir) }
    }

    private fun promote(): Boolean = try {
        ServiceCompat.startForeground(
            this, NOTIF_ID, buildNotification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        )
        true
    } catch (e: Exception) {
        lastMessage = "Cannot start foreground service: ${e.message}"
        false
    }

    private fun setPaused(paused: Boolean) {
        val now = System.currentTimeMillis()
        if (paused && state == State.RECORDING) {
            recordedMsBefore += now - resumedAt
            state = State.PAUSED
            pauseRequested = true
        } else if (!paused && state == State.PAUSED) {
            resumedAt = now
            state = State.RECORDING
            pauseRequested = false
        } else {
            return
        }
        getSystemService(NotificationManager::class.java).notify(NOTIF_ID, buildNotification())
    }

    private fun stopRecording() {
        stopRequested = true
        if (recordThread?.isAlive != true) finish()
    }

    private fun finish() {
        state = State.IDLE
        releaseWakeLock()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun releaseWakeLock() {
        try { wakeLock?.let { if (it.isHeld) it.release() } } catch (e: Exception) {}
        wakeLock = null
    }

    // ---- notification --------------------------------------------------------------------

    private fun buildNotification(): Notification {
        val paused = state == State.PAUSED
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val toggleAction = if (paused) ACTION_RESUME else ACTION_PAUSE
        val toggle = PendingIntent.getService(
            this, 1, Intent(this, RecorderService::class.java).setAction(toggleAction),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val stop = PendingIntent.getService(
            this, 2, Intent(this, RecorderService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val b = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_mic)
            .setContentTitle(if (paused) "openSnorelab: paused" else "openSnorelab: recording")
            .setContentText(if (paused) "Tap Resume to continue" else "Microphone is on")
            .setContentIntent(open)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .addAction(0, if (paused) "Resume" else "Pause", toggle)
            .addAction(0, "Stop", stop)
        if (!paused) {
            b.setShowWhen(true)
                .setUsesChronometer(true)
                .setWhen(System.currentTimeMillis() - elapsedMs())
        } else {
            b.setShowWhen(false)
        }
        return b.build()
    }

    // ---- recording thread ----------------------------------------------------------------

    private fun runRecording(dir: File) {
        try {
            levelsWriter = BufferedWriter(FileWriter(File(dir, "levels.csv")))
            eventsWriter = BufferedWriter(FileWriter(File(dir, "events.log")))
            levelsWriter!!.write("unix_ms,rms_dbfs,peak_dbfs\n")
            indexWriter = BufferedWriter(FileWriter(File(dir, "index.csv")))
            indexWriter!!.write("file,offset_samples,unix_ms\n")
            indexWriter!!.flush()
            segNo = 0
            useOpus = true
            sourceName = chooseSource().second
            gateParams = try {
                if (GateSettings.enabled(this)) GateSettings.load(this) else null
            } catch (e: Exception) {
                null
            }
            writeSessionJson(dir)
            event("start")
            gateParams?.let { g ->
                event(
                    "gate on mode=${g.mode} thresholdDb=${g.thresholdDb} hysteresisDb=${g.hysteresisDb} " +
                        "floorPercentile=${g.floorPercentile} floorWindowS=${g.floorWindowS} " +
                        "minActiveMs=${g.minActiveMs} preRollS=${g.preRollS} postRollS=${g.postRollS} minGapS=${g.minGapS}"
                )
            }

            var wasPaused = false
            while (!stopRequested) {
                if (pauseRequested) {
                    if (!wasPaused) { event("pause"); wasPaused = true }
                    Thread.sleep(200)
                    continue
                }
                if (wasPaused) { event("resume"); wasPaused = false }
                try {
                    recordUntilInterrupted(dir)
                } catch (e: Exception) {
                    event("error ${e.javaClass.simpleName}: ${e.message}")
                    lastMessage = "Error: ${e.message}"
                    Thread.sleep(2000)
                }
            }
            event("stop")
        } catch (e: Exception) {
            lastMessage = "Fatal: ${e.message}"
        } finally {
            try { levelsWriter?.close() } catch (e: Exception) {}
            try { eventsWriter?.close() } catch (e: Exception) {}
            try { indexWriter?.close() } catch (e: Exception) {}
            mainHandler.post { finish() }
        }
    }

    private fun chooseSource(): Pair<Int, String> {
        val am = getSystemService(AudioManager::class.java)
        val unprocessed = am.getProperty(AudioManager.PROPERTY_SUPPORT_AUDIO_SOURCE_UNPROCESSED) == "true"
        return if (unprocessed) Pair(MediaRecorder.AudioSource.UNPROCESSED, "UNPROCESSED")
        else Pair(MediaRecorder.AudioSource.VOICE_RECOGNITION, "VOICE_RECOGNITION")
    }

    @SuppressLint("MissingPermission")
    private fun createAudioRecord(): AudioRecord? {
        val minBuf = AudioRecord.getMinBufferSize(
            SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT
        )
        val bufSize = max(minBuf * 4, SAMPLE_RATE * 2)
        val rec = AudioRecord(
            chooseSource().first, SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT, bufSize
        )
        if (rec.state != AudioRecord.STATE_INITIALIZED) {
            rec.release()
            return null
        }
        return rec
    }

    /** Records until pause, stop, or a read error. Pausing closes the current segment cleanly. */
    private fun recordUntilInterrupted(dir: File) {
        val rec = createAudioRecord()
        if (rec == null) {
            event("error audio_record_init_failed")
            lastMessage = "Microphone unavailable"
            Thread.sleep(3000)
            return
        }
        writer = null
        samplesInSeg = 0
        nextSample = 0
        var samplesTotal = 0L
        val gate = gateParams?.let { SilenceGate(it) }
        var gateFailLogged = false
        val buf = ByteArray(SAMPLE_RATE / 10 * 2) // 100 ms
        var sumSq = 0.0
        var peak = 0
        var cnt = 0
        try {
            rec.startRecording()
            micStartMs = System.currentTimeMillis()
            event("mic_on source=$sourceName")
            while (!stopRequested && !pauseRequested) {
                // Without the gate a segment is opened before the read, as it always was.
                if (gate == null && !ensureSegment(dir, samplesTotal)) break
                val n = rec.read(buf, 0, buf.size)
                if (n < 0) {
                    event("error read_failed code=$n")
                    lastMessage = "Microphone read error ($n)"
                    break
                }
                val even = n and 1.inv()
                if (even == 0) continue

                var i = 0
                while (i < even) {
                    val s = ((buf[i + 1].toInt() shl 8) or (buf[i].toInt() and 0xFF)).toShort().toInt()
                    sumSq += s.toDouble() * s
                    val a = abs(s)
                    if (a > peak) peak = a
                    cnt++
                    if (cnt >= SAMPLE_RATE) {
                        val rms = sqrt(sumSq / cnt)
                        val rmsDb = toDb(rms)
                        lastDbfs = rmsDb
                        levelsWriter?.write(
                            String.format(Locale.US, "%d,%.1f,%.1f\n", System.currentTimeMillis(), rmsDb, toDb(peak.toDouble()))
                        )
                        levelsWriter?.flush()
                        sumSq = 0.0; peak = 0; cnt = 0
                    }
                    i += 2
                }

                if (gate == null) {
                    val ok = writeBytes(dir, buf, even, samplesTotal)
                    samplesTotal += even / 2
                    if (!ok) break
                } else {
                    samplesTotal += even / 2
                    val keep = gate.push(buf, even)
                    val fail = gate.failure
                    if (fail != null && !gateFailLogged) {
                        gateFailLogged = true
                        event("error gate_failed ${fail.javaClass.simpleName}: ${fail.message}; recording everything from here")
                    }
                    if (!writeFrames(dir, keep)) break
                }
            }
        } finally {
            try { rec.stop() } catch (e: Exception) {}
            rec.release()
            if (gate != null) {
                // Pausing or stopping: write what the gate still holds before closing the segment.
                try {
                    val rest = try { gate.finish() } catch (e: Exception) { gate.dumpAll() }
                    writeFrames(dir, rest)
                } catch (e: Exception) {
                    event("error gate_flush ${e.javaClass.simpleName}: ${e.message}")
                }
            }
            try { writer?.close() } catch (e: Exception) {}
            writer = null
            event("mic_off")
        }
        if (!stopRequested && !pauseRequested) Thread.sleep(1000)
    }

    private fun wallMs(sample: Long): Long = micStartMs + sample * 1000 / SAMPLE_RATE

    private fun indexRow(file: String, offset: Long, sample: Long) {
        try {
            indexWriter?.write("$file,$offset,${wallMs(sample)}\n")
            indexWriter?.flush()
        } catch (e: Exception) {}
    }

    /** Opens a new segment when there is none or the current one is full. False means: stop (low storage). */
    private fun ensureSegment(dir: File, startSample: Long): Boolean {
        if (writer != null && samplesInSeg < SAMPLE_RATE.toLong() * SEGMENT_SECONDS) return true
        writer?.close()
        writer = null
        if (dir.usableSpace < MIN_FREE_BYTES) {
            event("error low_storage_stop")
            lastMessage = "Stopped: low storage"
            stopRequested = true
            return false
        }
        segNo++
        segmentIndex = segNo
        val w = openSegment(dir, segNo)
        useOpus = w.isOpus
        writer = w
        samplesInSeg = 0
        nextSample = startSample
        event("segment_open ${w.file.name}")
        indexRow(w.file.name, 0, startSample)
        return true
    }

    /** Encodes [len] bytes that start at [startSample] (since mic start). A jump in position starts a new run. */
    private fun writeBytes(dir: File, pcm: ByteArray, len: Int, startSample: Long): Boolean {
        if (!ensureSegment(dir, startSample)) return false
        val w = writer ?: return true
        if (startSample != nextSample) indexRow(w.file.name, samplesInSeg, startSample)
        try {
            w.write(pcm, len)
            samplesInSeg += len / 2
            nextSample = startSample + len / 2
        } catch (e: Exception) {
            event("error encode ${e.javaClass.simpleName}: ${e.message}")
            if (w.isOpus) useOpus = false // fall back to AAC for the next segment
            try { w.close() } catch (x: Exception) {}
            writer = null
        }
        return true
    }

    private fun writeFrames(dir: File, frames: List<GateFrame>): Boolean {
        for (f in frames) {
            if (!writeBytes(dir, f.pcm, f.len, f.index.toLong() * FRAME_SAMPLES)) return false
        }
        return true
    }

    private fun openSegment(dir: File, no: Int): SegmentWriter {
        if (useOpus) {
            val f = File(dir, String.format(Locale.US, "seg_%03d.ogg", no))
            try {
                return SegmentWriter(f, true)
            } catch (e: Exception) {
                event("opus_unavailable ${e.javaClass.simpleName}: ${e.message}")
                f.delete()
                useOpus = false
            }
        }
        return SegmentWriter(File(dir, String.format(Locale.US, "seg_%03d.m4a", no)), false)
    }

    private fun toDb(x: Double): Double = 20.0 * log10(max(x, 1.0) / 32768.0)

    @Synchronized
    private fun event(msg: String) {
        try {
            eventsWriter?.write("${System.currentTimeMillis()},$msg\n")
            eventsWriter?.flush()
        } catch (e: Exception) {}
    }

    private fun writeSessionJson(dir: File) {
        val j = JSONObject()
        j.put("started_unix_ms", System.currentTimeMillis())
        j.put("started_local", SimpleDateFormat("yyyy-MM-dd HH:mm:ss Z", Locale.US).format(Date()))
        j.put("device", "${Build.MANUFACTURER} ${Build.MODEL}")
        j.put("android_sdk", Build.VERSION.SDK_INT)
        j.put("sample_rate", SAMPLE_RATE)
        j.put("audio_source", sourceName)
        j.put("opus_bitrate", OPUS_BITRATE)
        j.put("aac_fallback_bitrate", AAC_BITRATE)
        j.put("segment_seconds", SEGMENT_SECONDS)
        val g = gateParams
        if (g == null) {
            j.put("gate", JSONObject.NULL)
        } else {
            j.put("gate", JSONObject().apply {
                put("mode", g.mode)
                put("thresholdDb", g.thresholdDb)
                put("hysteresisDb", g.hysteresisDb)
                put("floorPercentile", g.floorPercentile)
                put("floorWindowS", g.floorWindowS)
                put("minActiveMs", g.minActiveMs)
                put("preRollS", g.preRollS)
                put("postRollS", g.postRollS)
                put("minGapS", g.minGapS)
            })
        }
        File(dir, "session.json").writeText(j.toString(2))
    }
}

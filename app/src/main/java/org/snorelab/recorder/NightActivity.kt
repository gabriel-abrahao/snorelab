package org.snorelab.recorder

import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.media.AudioAttributes
import android.media.MediaPlayer
import android.media.audiofx.LoudnessEnhancer
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.widget.Button
import android.widget.CheckBox
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.SeekBar
import android.widget.TextView
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONObject
import java.io.File
import java.util.Locale
import kotlin.concurrent.thread

/** One recording: play its segments, and export the whole folder as a zip. */
class NightActivity : Activity() {

    companion object {
        const val EXTRA_PATH = "path"
        private const val REQUEST_SAVE = 1
        private const val BOOST_MILLIBEL = 2000
    }

    private lateinit var night: File
    private lateinit var status: TextView
    private lateinit var position: TextView
    private lateinit var seek: SeekBar
    private lateinit var btnPlay: Button
    private lateinit var boost: CheckBox
    private lateinit var btnShare: Button
    private lateinit var btnSave: Button

    private var player: MediaPlayer? = null
    private var enhancer: LoudnessEnhancer? = null
    private var seeking = false

    private val handler = Handler(Looper.getMainLooper())
    private val ticker = object : Runnable {
        override fun run() {
            // The microphone would pick up the playback (Resume can come from the notification).
            if (RecorderService.state == RecorderService.State.RECORDING && player?.isPlaying == true) {
                player?.pause()
                status.text = "Playback paused: a recording is running."
            }
            showPosition()
            handler.postDelayed(this, 500)
        }
    }

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    private fun gap() = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
    ).apply { topMargin = dp(8) }

    private fun button(label: String, onClick: () -> Unit) = Button(this).apply {
        text = label
        textSize = 16f
        Brand.outline(this)
        setOnClickListener { onClick() }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        night = File(intent.getStringExtra(EXTRA_PATH) ?: "")

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(20), dp(20), dp(20))
        }
        root.addView(TextView(this).apply { setTextColor(getColor(R.color.ink)); textSize = 26f; typeface = resources.getFont(R.font.gabarito_heavy); text = night.name })
        btnShare = button("Share as zip") { share() }.also { root.addView(it, gap()) }
        btnSave = button("Save zip to\u2026") { pickDestination() }.also { root.addView(it, gap()) }
        status = TextView(this).apply { setTextColor(getColor(R.color.ink)); textSize = 14f }.also { root.addView(it) }
        if (wasGated()) {
            root.addView(TextView(this).apply { setTextColor(getColor(R.color.ink))
                textSize = 14f
                text = "Silent stretches were cut from this recording. index.csv lists where each piece of audio belongs in time."
            })
        }
        position = TextView(this).apply { setTextColor(getColor(R.color.ink)); textSize = 16f; text = "Tap a segment to play it." }
            .also { root.addView(it) }
        seek = SeekBar(this).also { root.addView(it) }
        btnPlay = button("Play / pause") { toggle() }.also { Brand.primary(it); it.isEnabled = false; root.addView(it, gap()) }
        boost = CheckBox(this).apply {
            setTextColor(getColor(R.color.ink))
            text = "Boost volume (+20 dB, also boosts noise)"
            setOnCheckedChangeListener { _, on -> enhancer?.enabled = on }
        }.also { root.addView(it) }

        seek.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(bar: SeekBar, value: Int, fromUser: Boolean) {
                if (fromUser) player?.seekTo(value)
            }
            override fun onStartTrackingTouch(bar: SeekBar) { seeking = true }
            override fun onStopTrackingTouch(bar: SeekBar) { seeking = false }
        })

        val segments = night.listFiles { f -> f.name.startsWith("seg_") }?.sortedBy { it.name }
            ?: emptyList()
        for (f in segments) {
            val label = String.format(Locale.US, "%s  (%.1f MB)", f.name, f.length() / (1024.0 * 1024.0))
            root.addView(button(label) { play(f) }, gap())
        }

        val scroll = ScrollView(this).apply { addView(root) }
        setContentView(scroll)
        ViewCompat.setOnApplyWindowInsetsListener(scroll) { v, insets ->
            val b = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            v.setPadding(b.left, b.top, b.right, b.bottom)
            insets
        }
    }

    private fun wasGated(): Boolean = runCatching {
        JSONObject(File(night, "session.json").readText()).optJSONObject("gate") != null
    }.getOrDefault(false)

    override fun onResume() {
        super.onResume()
        handler.post(ticker)
    }

    override fun onPause() {
        handler.removeCallbacks(ticker)
        player?.pause()
        super.onPause()
    }

    override fun onDestroy() {
        release()
        super.onDestroy()
    }

    // ---- playback ------------------------------------------------------------------------

    private fun play(f: File) {
        if (RecorderService.state == RecorderService.State.RECORDING) {
            status.text = "Pause or stop the recording before playing."
            return
        }
        release()
        val p = MediaPlayer()
        try {
            p.setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                    .build()
            )
            p.setDataSource(f.absolutePath)
            p.prepare()
        } catch (e: Exception) {
            p.release()
            status.text = "Cannot play ${f.name}: ${e.message}"
            return
        }
        player = p
        enhancer = runCatching {
            LoudnessEnhancer(p.audioSessionId).apply {
                setTargetGain(BOOST_MILLIBEL)
                enabled = boost.isChecked
            }
        }.getOrNull()
        seek.max = p.duration.coerceAtLeast(0)
        btnPlay.isEnabled = true
        status.text = "Playing ${f.name}"
        p.start()
        showPosition()
    }

    private fun toggle() {
        val p = player ?: return
        if (p.isPlaying) p.pause()
        else if (RecorderService.state != RecorderService.State.RECORDING) p.start()
    }

    private fun showPosition() {
        val p = player ?: return
        if (!seeking) seek.progress = p.currentPosition
        position.text = "${time(p.currentPosition)} / ${time(p.duration)}"
    }

    private fun time(ms: Int): String {
        val s = ms.coerceAtLeast(0) / 1000
        return String.format(Locale.US, "%d:%02d", s / 60, s % 60)
    }

    private fun release() {
        enhancer?.release()
        enhancer = null
        player?.release()
        player = null
    }

    // ---- export --------------------------------------------------------------------------

    private fun isBeingRecorded() =
        RecorderService.state != RecorderService.State.IDLE && RecorderService.sessionName == night.name

    /** Runs [work] off the main thread with the export buttons disabled. */
    private fun export(work: () -> Unit, done: () -> Unit) {
        btnShare.isEnabled = false
        btnSave.isEnabled = false
        status.text = "Zipping\u2026"
        thread(name = "snorelab-export") {
            val error = runCatching { work() }.exceptionOrNull()
            runOnUiThread {
                btnShare.isEnabled = true
                btnSave.isEnabled = true
                if (isDestroyed) return@runOnUiThread
                if (error != null) status.text = "Export failed: ${error.message}" else done()
            }
        }
    }

    private fun share() {
        if (isBeingRecorded()) {
            status.text = "Stop the recording before exporting it."
            return
        }
        val dir = File(cacheDir, "export")
        val zip = File(dir, "snorelab_${night.name}.zip")
        export({
            dir.mkdirs()
            dir.listFiles()?.forEach { it.delete() }
            zip.outputStream().use { Storage.zip(night, it) }
        }) {
            status.text = ""
            val uri = FileProvider.getUriForFile(this, "$packageName.files", zip)
            val send = Intent(Intent.ACTION_SEND)
                .setType("application/zip")
                .putExtra(Intent.EXTRA_STREAM, uri)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            send.clipData = ClipData.newRawUri(zip.name, uri)
            startActivity(Intent.createChooser(send, "Share recording"))
        }
    }

    private fun pickDestination() {
        if (isBeingRecorded()) {
            status.text = "Stop the recording before exporting it."
            return
        }
        val create = Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("application/zip")
            .putExtra(Intent.EXTRA_TITLE, "snorelab_${night.name}.zip")
        startActivityForResult(create, REQUEST_SAVE)
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        val uri: Uri = data?.data ?: return
        if (requestCode != REQUEST_SAVE || resultCode != RESULT_OK) return
        export({
            val out = contentResolver.openOutputStream(uri) ?: error("cannot open destination")
            out.use { Storage.zip(night, it) }
        }) { status.text = "Saved." }
    }
}

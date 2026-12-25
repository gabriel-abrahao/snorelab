package org.snorelab.recorder

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.view.View
import android.widget.Button
import android.widget.CheckBox
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import java.util.Locale

/** Minimal control screen: start / pause / stop, live level, list of recordings. */
class MainActivity : Activity() {

    private lateinit var status: TextView
    private lateinit var detail: TextView
    private lateinit var hint: TextView
    private lateinit var sessions: LinearLayout
    private lateinit var shared: CheckBox
    private lateinit var gateBox: CheckBox
    private var listed = ""
    private lateinit var btnStart: Button
    private lateinit var btnPause: Button
    private lateinit var btnStop: Button
    private lateinit var btnBattery: Button
    private var pendingStart = false
    private var tick = 0

    private val handler = Handler(Looper.getMainLooper())
    private val ticker = object : Runnable {
        override fun run() {
            refresh()
            handler.postDelayed(this, 1000)
        }
    }

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    private fun text(size: Float, bold: Boolean = false) = TextView(this).apply {
        textSize = size
        if (bold) setTypeface(typeface, android.graphics.Typeface.BOLD)
        setPadding(0, dp(6), 0, dp(6))
    }

    private fun button(label: String, onClick: () -> Unit) = Button(this).apply {
        text = label
        setOnClickListener { onClick() }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(20), dp(20), dp(20))
        }
        root.addView(text(26f, true).apply { this.text = "SnoreLab recorder" })
        status = text(20f, true).also { root.addView(it) }
        detail = text(16f).also { root.addView(it) }
        btnStart = button("Start recording") { clickStart() }.also { root.addView(it) }
        btnPause = button("Pause") { clickPause() }.also { root.addView(it) }
        btnStop = button("Stop") { clickStop() }.also { root.addView(it) }
        btnBattery = button("Allow unrestricted battery use") { clickBattery() }.also { root.addView(it) }
        hint = text(14f).also { root.addView(it) }
        shared = CheckBox(this).apply {
            text = "Save new recordings in ${Storage.SHARED_LABEL} (easy to copy, but other apps can read them)"
            isChecked = Storage.useShared(this@MainActivity)
            setOnCheckedChangeListener { _, on ->
                Storage.setUseShared(this@MainActivity, on)
                refresh()
            }
        }.also { root.addView(it) }
        gateBox = CheckBox(this).apply {
            text = "Discard silent stretches (dropped audio cannot be recovered; the level timeline stays complete)"
            isChecked = GateSettings.enabled(this@MainActivity)
            setOnCheckedChangeListener { _, on -> GateSettings.setEnabled(this@MainActivity, on) }
        }.also { root.addView(it) }
        root.addView(button("Silence settings") {
            startActivity(Intent(this, GateActivity::class.java))
        })
        root.addView(button("Open lab") {
            startActivity(Intent(this, LabActivity::class.java))
        })
        root.addView(text(16f, true).apply { this.text = "Recordings (tap to play or export)" })
        sessions = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }.also { root.addView(it) }

        val scroll = ScrollView(this).apply { addView(root) }
        setContentView(scroll)
        ViewCompat.setOnApplyWindowInsetsListener(scroll) { v, insets ->
            val b = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            v.setPadding(b.left, b.top, b.right, b.bottom)
            insets
        }
    }

    override fun onResume() {
        super.onResume()
        handler.post(ticker)
    }

    override fun onPause() {
        handler.removeCallbacks(ticker)
        super.onPause()
    }

    // ---- actions -------------------------------------------------------------------------

    private fun micGranted() =
        checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    private fun notifPermissionMissing() =
        Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED

    private fun clickStart() {
        val missing = mutableListOf<String>()
        if (!micGranted()) missing.add(Manifest.permission.RECORD_AUDIO)
        if (notifPermissionMissing()) missing.add(Manifest.permission.POST_NOTIFICATIONS)
        if (missing.isNotEmpty()) {
            pendingStart = true
            requestPermissions(missing.toTypedArray(), 1)
            return
        }
        doStart()
    }

    private fun doStart() {
        val i = Intent(this, RecorderService::class.java).setAction(RecorderService.ACTION_START)
        ContextCompat.startForegroundService(this, i)
        handler.postDelayed({ refresh() }, 300)
    }

    private fun clickPause() {
        val action = if (RecorderService.state == RecorderService.State.PAUSED)
            RecorderService.ACTION_RESUME else RecorderService.ACTION_PAUSE
        startService(Intent(this, RecorderService::class.java).setAction(action))
        handler.postDelayed({ refresh() }, 200)
    }

    private fun clickStop() {
        startService(Intent(this, RecorderService::class.java).setAction(RecorderService.ACTION_STOP))
        handler.postDelayed({ refresh() }, 500)
    }

    private fun clickBattery() {
        try {
            startActivity(
                Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName"))
            )
        } catch (e: Exception) {
            startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (pendingStart) {
            pendingStart = false
            if (micGranted()) doStart() else hint.text = "Microphone permission is required to record."
        }
    }

    // ---- display -------------------------------------------------------------------------

    private fun fmt(ms: Long): String {
        val s = ms / 1000
        return String.format(Locale.US, "%d:%02d:%02d", s / 3600, (s / 60) % 60, s % 60)
    }

    private fun refresh() {
        val st = RecorderService.state
        when (st) {
            RecorderService.State.IDLE -> {
                status.text = "Idle"
                detail.text = ""
            }
            RecorderService.State.RECORDING -> {
                status.text = "Recording  " + fmt(RecorderService.elapsedMs())
                detail.text = String.format(
                    Locale.US, "Level %.0f dBFS  |  segment %d\nSession %s",
                    RecorderService.lastDbfs, RecorderService.segmentIndex, RecorderService.sessionName
                )
            }
            RecorderService.State.PAUSED -> {
                status.text = "Paused  " + fmt(RecorderService.elapsedMs())
                detail.text = "Session " + RecorderService.sessionName
            }
        }
        val idle = st == RecorderService.State.IDLE
        btnStart.isEnabled = idle
        btnPause.isEnabled = !idle
        btnPause.text = if (st == RecorderService.State.PAUSED) "Resume" else "Pause"
        btnStop.isEnabled = !idle

        val pm = getSystemService(PowerManager::class.java)
        btnBattery.visibility = if (pm.isIgnoringBatteryOptimizations(packageName)) View.GONE else View.VISIBLE

        val notes = mutableListOf<String>()
        RecorderService.lastMessage?.let { notes.add(it) }
        if (!NotificationManagerCompat.from(this).areNotificationsEnabled()) {
            notes.add("Notifications are off: the recording still runs, but you will not see the Pause/Stop notification.")
        }
        shared.isEnabled = idle
        gateBox.isEnabled = idle
        hint.text = notes.joinToString("\n")

        if (tick++ % 5 == 0) listSessions()
    }

    private fun listSessions() {
        val rows = Storage.nights(this).take(15).map { d ->
            val files = d.listFiles() ?: emptyArray()
            val segs = files.count { it.name.startsWith("seg_") }
            val mb = files.sumOf { it.length() } / (1024.0 * 1024.0)
            val where = if (Storage.isShared(d)) "Download" else "app folder"
            Pair(d, String.format(Locale.US, "%s  |  %d segments  |  %.1f MB  |  %s", d.name, segs, mb, where))
        }
        // Rebuild only on change, so a rebuild does not swallow a tap.
        val key = rows.joinToString("\n") { it.second }
        if (key == listed && sessions.childCount > 0) return
        listed = key
        sessions.removeAllViews()
        if (rows.isEmpty()) sessions.addView(text(14f).apply { this.text = "None yet." })
        for ((dir, label) in rows) {
            sessions.addView(button(label) {
                startActivity(
                    Intent(this, NightActivity::class.java).putExtra(NightActivity.EXTRA_PATH, dir.absolutePath)
                )
            }.apply { isAllCaps = false })
        }
    }
}

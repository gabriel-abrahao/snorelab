package org.snorelab.recorder

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.Button
import android.widget.CheckBox
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import java.util.Locale

/** Control screen. By day: start, recordings and options. While recording: a dim screen with time, level, pause and stop. */
class MainActivity : Activity() {

    private lateinit var root: FrameLayout
    private lateinit var day: View
    private lateinit var night: View
    private lateinit var nightCol: LinearLayout
    private lateinit var sheet: LinearLayout
    private lateinit var status: TextView
    private lateinit var clock: TextView
    private lateinit var bars: LevelBars
    private lateinit var level: TextView
    private lateinit var segment: TextView
    private lateinit var session: TextView
    private lateinit var dayHint: TextView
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

    private fun dp(v: Int) = Brand.dp(this, v)
    private fun font(id: Int) = resources.getFont(id)

    private fun text(size: Float, bold: Boolean = false, color: Int = getColor(R.color.ink)) = TextView(this).apply {
        textSize = size
        setTextColor(color)
        typeface = font(if (bold) R.font.gabarito_heavy else R.font.gabarito)
        setPadding(0, dp(4), 0, dp(4))
    }

    private fun button(label: String, onClick: () -> Unit) = Button(this).apply {
        text = label
        textSize = 16f
        setOnClickListener { onClick() }
    }

    private fun box(width: Int, height: Int, top: Int = 0, weight: Float = 0f) =
        LinearLayout.LayoutParams(width, height, weight).apply { topMargin = dp(top) }

    private fun wide(top: Int = 0) = box(MATCH_PARENT, WRAP_CONTENT, top)

    private fun openLab() = startActivity(Intent(this, LabActivity::class.java))

    /** Wordmark on the left, "Open lab" on the right. */
    private fun header(ink: Int, regular: Int, bold: Int, style: (Button) -> Unit) = LinearLayout(this).apply {
        gravity = Gravity.CENTER_VERTICAL
        addView(text(25f, color = ink).apply { text = Brand.wordmark(font(regular), font(bold)); letterSpacing = -0.02f }, box(0, WRAP_CONTENT, 0, 1f))
        addView(button("Open lab") { openLab() }.also(style))
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        root = FrameLayout(this)
        day = buildDay().also { root.addView(it) }
        night = buildNight().also { root.addView(it) }
        setContentView(root)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val b = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            v.setPadding(b.left, b.top, b.right, 0)
            sheet.setPadding(dp(20), dp(8), dp(20), dp(24) + b.bottom)
            nightCol.setPadding(dp(20), dp(16), dp(20), dp(20) + b.bottom)
            insets
        }
        refresh()
    }

    /** Before and after the night: the sleeping face, the start button, options and recordings. */
    private fun buildDay(): View {
        val col = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        col.addView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(getColor(R.color.brand))
            setPadding(dp(20), dp(16), dp(20), dp(36))
            addView(header(getColor(R.color.on_brand), R.font.gabarito, R.font.gabarito_heavy) { Brand.primary(it) }, wide())
            addView(ImageView(context).apply {
                setImageResource(R.drawable.face)
                importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
            }, box(MATCH_PARENT, dp(200), 28))
        })
        sheet = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(8), dp(20), dp(24))
            val r = dp(32).toFloat()
            background = GradientDrawable().apply {
                setColor(getColor(R.color.sheet))
                cornerRadii = floatArrayOf(r, r, r, r, 0f, 0f, 0f, 0f)
            }
        }
        btnStart = button("Start recording") { clickStart() }.also { Brand.primary(it); it.textSize = 21f; it.minHeight = dp(66); sheet.addView(it, wide(16)) }
        dayHint = text(15f).also { sheet.addView(it, wide(8)) }
        btnBattery = button("Allow unrestricted battery use") { clickBattery() }.also { Brand.outline(it); sheet.addView(it, wide(8)) }

        sheet.addView(text(20f, true).apply { text = "Recordings" }, wide(20))
        sessions = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }.also { sheet.addView(it, wide()) }

        sheet.addView(text(20f, true).apply { text = "Options" }, wide(20))
        shared = CheckBox(this).apply {
            text = "Save new recordings in ${Storage.SHARED_LABEL} (easy to copy, but other apps can read them)"
            isChecked = Storage.useShared(this@MainActivity)
            setOnCheckedChangeListener { _, on ->
                Storage.setUseShared(this@MainActivity, on)
                refresh()
            }
        }.also { sheet.addView(it, wide(4)) }
        gateBox = CheckBox(this).apply {
            text = "Discard silent stretches (dropped audio cannot be recovered; the level timeline stays complete)"
            isChecked = GateSettings.enabled(this@MainActivity)
            setOnCheckedChangeListener { _, on -> GateSettings.setEnabled(this@MainActivity, on) }
        }.also { sheet.addView(it, wide(8)) }
        for (c in listOf(shared, gateBox)) { c.textSize = 16f; c.setTextColor(getColor(R.color.ink)); c.typeface = font(R.font.gabarito); c.setPadding(dp(8), dp(6), 0, dp(6)) }
        sheet.addView(button("Silence settings") {
            startActivity(Intent(this, GateActivity::class.java))
        }.also { Brand.outline(it) }, wide(12))
        col.addView(sheet, box(MATCH_PARENT, WRAP_CONTENT, 0, 1f))
        return ScrollView(this).apply { isFillViewport = true; addView(col) }
    }

    /** While recording: dim red on black, so the screen does not light up the bedroom. */
    private fun buildNight(): View {
        val red = getColor(R.color.night_ink)
        val mono = font(R.font.sometype)
        fun square(b: Button) = Brand.style(b, Color.BLACK, red, red, 0, font(R.font.sometype_bold))
        fun line(size: Float) = text(size, color = red).apply { typeface = mono }
        fun rule() = View(this).apply { setBackgroundColor(getColor(R.color.night_line)) }
        fun row(name: String): TextView {
            val value = line(16f)
            nightCol.addView(rule(), box(MATCH_PARENT, dp(1)))
            nightCol.addView(LinearLayout(this).apply {
                setPadding(0, dp(8), 0, dp(8))
                addView(line(16f).apply { text = name }, box(0, WRAP_CONTENT, 0, 1f))
                addView(value)
            }, wide())
            return value
        }
        nightCol = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(16), dp(20), dp(20))
        }
        nightCol.addView(header(red, R.font.sometype, R.font.sometype_bold) { square(it) }, wide())
        status = line(16f).also { nightCol.addView(it, wide(48)) }
        clock = text(64f, color = red).apply {
            typeface = font(R.font.sometype_bold)
            letterSpacing = -0.06f
            setSingleLine()
            setAutoSizeTextTypeUniformWithConfiguration(28, 64, 1, TypedValue.COMPLEX_UNIT_SP)
        }.also { nightCol.addView(it, box(MATCH_PARENT, dp(84))) }
        bars = LevelBars(this).also { nightCol.addView(it, box(MATCH_PARENT, dp(110), 20)) }
        nightCol.addView(View(this), box(0, dp(24)))
        level = row("Level now")
        segment = row("Segment")
        session = row("Session")
        nightCol.addView(rule(), box(MATCH_PARENT, dp(1)))
        hint = line(14f).also { nightCol.addView(it, wide(8)) }
        nightCol.addView(View(this), box(0, 0, 0, 1f))
        nightCol.addView(LinearLayout(this).apply {
            btnPause = button("Pause") { clickPause() }.also { square(it); it.minHeight = dp(64); it.textSize = 18f }
            btnStop = button("Stop") { clickStop() }.also { square(it); it.minHeight = dp(64); it.textSize = 18f }
            addView(btnPause, box(0, WRAP_CONTENT, 0, 1f).apply { marginEnd = dp(12) })
            addView(btnStop, box(0, WRAP_CONTENT, 0, 1f))
        }, wide(20))
        return ScrollView(this).apply { isFillViewport = true; setBackgroundColor(Color.BLACK); addView(nightCol) }
    }

    private fun showNight(on: Boolean) {
        night.visibility = if (on) View.VISIBLE else View.GONE
        day.visibility = if (on) View.GONE else View.VISIBLE
        root.setBackgroundColor(if (on) Color.BLACK else getColor(R.color.brand))
        val dark = on || resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
        WindowCompat.getInsetsController(window, root).apply {
            isAppearanceLightStatusBars = !dark
            isAppearanceLightNavigationBars = !dark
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
            if (micGranted()) doStart() else RecorderService.lastMessage = "Microphone permission is required to record."
            refresh()
        }
    }

    // ---- display -------------------------------------------------------------------------

    private fun fmt(ms: Long): String {
        val s = ms / 1000
        return String.format(Locale.US, "%02d:%02d:%02d", s / 3600, (s / 60) % 60, s % 60)
    }

    private fun refresh() {
        val st = RecorderService.state
        val idle = st == RecorderService.State.IDLE
        val paused = st == RecorderService.State.PAUSED
        showNight(!idle)
        if (idle) {
            bars.clear()
        } else {
            status.text = if (paused) "Paused" else "Recording"
            clock.text = fmt(RecorderService.elapsedMs())
            level.text = if (paused) "-" else String.format(Locale.US, "%.0f dBFS", RecorderService.lastDbfs)
            segment.text = RecorderService.segmentIndex.toString()
            session.text = RecorderService.sessionName
            if (!paused) bars.add(RecorderService.lastDbfs)
        }
        btnStart.isEnabled = idle
        btnPause.isEnabled = !idle
        btnPause.text = if (paused) "Resume" else "Pause"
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
        for (h in listOf(hint, dayHint)) {
            h.text = notes.joinToString("\n")
            h.visibility = if (notes.isEmpty()) View.GONE else View.VISIBLE
        }

        if (tick++ % 5 == 0) listSessions()
    }

    private fun listSessions() {
        val rows = Storage.nights(this).take(15).map { d ->
            val files = d.listFiles() ?: emptyArray()
            val segs = files.count { it.name.startsWith("seg_") }
            val mb = files.sumOf { it.length() } / (1024.0 * 1024.0)
            val where = if (Storage.isShared(d)) "Download" else "app folder"
            Pair(d, String.format(Locale.US, "%s\n%d segments, %.1f MB, %s", d.name, segs, mb, where))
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
            }.apply {
                Brand.outline(this)
                gravity = Gravity.START or Gravity.CENTER_VERTICAL
            }, wide(8))
        }
    }
}

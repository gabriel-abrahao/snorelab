package org.snorelab.recorder

import android.app.Activity
import android.os.Bundle
import android.text.InputType
import android.view.View
import android.widget.AdapterView
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Spinner
import android.widget.TextView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

/** Parameters of the silence gate. Names and meaning match the desktop lab. */
class GateActivity : Activity() {

    private class Field(
        val label: String,
        val edit: EditText,
        val range: () -> ClosedFloatingPointRange<Double>,
        val hint: TextView,
    )

    private val modes = listOf("relative", "absolute")
    private lateinit var mode: Spinner
    private lateinit var status: TextView
    private val fields = LinkedHashMap<String, Field>()

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    private fun text(size: Float, bold: Boolean = false) = TextView(this).apply {
        textSize = size
        setTextColor(getColor(R.color.ink))
        typeface = resources.getFont(if (bold) R.font.gabarito_heavy else R.font.gabarito)
        setPadding(0, dp(6), 0, dp(2))
    }

    private fun currentMode() = modes[mode.selectedItemPosition.coerceAtLeast(0)]

    private fun addField(root: LinearLayout, key: String, label: String, range: () -> ClosedFloatingPointRange<Double>) {
        root.addView(text(15f, true).apply { this.text = label })
        val edit = EditText(this).apply {
            inputType = InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_FLAG_DECIMAL or InputType.TYPE_NUMBER_FLAG_SIGNED
            setSingleLine()
        }
        root.addView(edit)
        val hint = text(12f).also { root.addView(it) }
        fields[key] = Field(label, edit, range, hint)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(20), dp(20), dp(20))
        }
        root.addView(text(24f, true).apply { this.text = "Silence settings" })
        root.addView(text(14f).apply {
            this.text = "Used when \"Discard silent stretches\" is ticked on the main screen. The values are read " +
                "when a recording starts. Audio that is dropped cannot be recovered. The level timeline " +
                "(levels.csv) is always complete. Copy the numbers by hand from the desktop lab."
        })

        root.addView(text(15f, true).apply { this.text = "Mode" })
        mode = Spinner(this).apply {
            adapter = ArrayAdapter(
                this@GateActivity, android.R.layout.simple_spinner_dropdown_item,
                listOf("relative (dB above the noise floor)", "absolute (dBFS)")
            )
        }
        root.addView(mode)

        addField(root, "thresholdDb", "Threshold (dB)") { GateLimits.threshold(currentMode()) }
        addField(root, "hysteresisDb", "Hysteresis (dB)") { GateLimits.HYSTERESIS }
        addField(root, "floorPercentile", "Floor percentile") { GateLimits.PERCENTILE }
        addField(root, "floorWindowS", "Floor window (s)") { GateLimits.WINDOW }
        addField(root, "minActiveMs", "Minimum sound (ms)") { GateLimits.MIN_ACTIVE }
        addField(root, "preRollS", "Pre-roll (s)") { GateLimits.PRE_ROLL }
        addField(root, "postRollS", "Post-roll (s)") { GateLimits.POST_ROLL }
        addField(root, "minGapS", "Shortest gap to cut (s)") { GateLimits.MIN_GAP }

        status = text(14f).also { root.addView(it) }
        root.addView(Button(this).apply {
            text = "Save"
            textSize = 16f
            Brand.primary(this)
            setOnClickListener { save() }
        })
        root.addView(Button(this).apply {
            text = "Reset to defaults"
            textSize = 16f
            Brand.outline(this)
            setOnClickListener {
                fill(DEFAULT_GATE)
                GateSettings.save(this@GateActivity, DEFAULT_GATE)
                status.text = "Defaults restored and saved."
            }
        }, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(8) })

        fill(GateSettings.load(this))
        mode.onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
            override fun onItemSelected(parent: AdapterView<*>?, view: View?, position: Int, id: Long) = showRanges()
            override fun onNothingSelected(parent: AdapterView<*>?) {}
        }

        val scroll = ScrollView(this).apply { addView(root) }
        setContentView(scroll)
        ViewCompat.setOnApplyWindowInsetsListener(scroll) { v, insets ->
            val b = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            v.setPadding(b.left, b.top, b.right, b.bottom)
            insets
        }
    }

    private fun num(x: Double): String = if (x == Math.floor(x) && Math.abs(x) < 1e9) x.toLong().toString() else x.toString()

    private fun fill(g: GateParams) {
        mode.setSelection(modes.indexOf(g.mode).coerceAtLeast(0))
        fields["thresholdDb"]!!.edit.setText(num(g.thresholdDb))
        fields["hysteresisDb"]!!.edit.setText(num(g.hysteresisDb))
        fields["floorPercentile"]!!.edit.setText(num(g.floorPercentile))
        fields["floorWindowS"]!!.edit.setText(num(g.floorWindowS))
        fields["minActiveMs"]!!.edit.setText(num(g.minActiveMs))
        fields["preRollS"]!!.edit.setText(num(g.preRollS))
        fields["postRollS"]!!.edit.setText(num(g.postRollS))
        fields["minGapS"]!!.edit.setText(num(g.minGapS))
        showRanges()
    }

    private fun showRanges() {
        for (f in fields.values) {
            val r = f.range()
            f.hint.text = "Allowed: ${num(r.start)} to ${num(r.endInclusive)}"
        }
    }

    private fun save() {
        val v = HashMap<String, Double>()
        var firstBad: EditText? = null
        for ((key, f) in fields) {
            val x = f.edit.text.toString().trim().toDoubleOrNull()
            val r = f.range()
            if (x == null || x.isNaN() || x.isInfinite() || x !in r) {
                f.edit.error = "Enter a number from ${num(r.start)} to ${num(r.endInclusive)}"
                if (firstBad == null) firstBad = f.edit
            } else {
                f.edit.error = null
                v[key] = x
            }
        }
        if (firstBad != null) {
            firstBad.requestFocus()
            status.text = "Not saved: fix the marked fields."
            return
        }
        val g = GateParams(
            currentMode(), v["thresholdDb"]!!, v["hysteresisDb"]!!, v["floorPercentile"]!!, v["floorWindowS"]!!,
            v["minActiveMs"]!!, v["preRollS"]!!, v["postRollS"]!!, v["minGapS"]!!,
        )
        GateSettings.save(this, g)
        status.text = "Saved. Applies to the next recording."
    }
}

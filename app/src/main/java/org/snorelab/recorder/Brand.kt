package org.snorelab.recorder

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.text.SpannableString
import android.text.Spanned
import android.text.style.TypefaceSpan
import android.view.View
import android.widget.Button

/** The look shared by the screens: round shapes and colours that follow the system theme; dim red on black while recording. */
object Brand {
    fun dp(c: Context, v: Int) = (v * c.resources.displayMetrics.density).toInt()

    fun wordmark(regular: Typeface, bold: Typeface) = SpannableString("openSnorelab").apply {
        setSpan(TypefaceSpan(regular), 0, 4, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        setSpan(TypefaceSpan(bold), 4, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
    }

    /** A filled or outlined button. [radius] in dp; 0 gives the square night shape. */
    fun style(b: Button, fill: Int, ink: Int, stroke: Int? = null, radius: Int = 28, font: Typeface? = null) {
        val c = b.context
        val r = dp(c, radius).toFloat()
        val shape = GradientDrawable().apply {
            setColor(fill)
            cornerRadius = r
            if (stroke != null) setStroke(dp(c, 1).coerceAtLeast(1), stroke)
        }
        val mask = GradientDrawable().apply { setColor(Color.WHITE); cornerRadius = r }
        b.background = RippleDrawable(ColorStateList.valueOf(ink and 0x00FFFFFF or 0x33000000), shape, mask)
        b.setTextColor(
            ColorStateList(
                arrayOf(intArrayOf(-android.R.attr.state_enabled), intArrayOf()),
                intArrayOf(ink and 0x00FFFFFF or 0x73000000, ink)
            )
        )
        b.stateListAnimator = null
        b.isAllCaps = false
        b.letterSpacing = 0f
        b.typeface = font ?: c.resources.getFont(R.font.gabarito_heavy)
        b.setPadding(dp(c, 18), dp(c, 10), dp(c, 18), dp(c, 10))
        b.minHeight = dp(c, 48)
        b.minimumHeight = dp(c, 48)
    }

    fun primary(b: Button) = style(b, b.context.getColor(R.color.primary), b.context.getColor(R.color.on_primary))

    fun outline(b: Button) = style(
        b, b.context.getColor(R.color.card), b.context.getColor(R.color.ink), b.context.getColor(R.color.line),
        font = b.context.resources.getFont(R.font.gabarito)
    )
}

/** The last minute of levels as bars, one per second, newest on the right. */
class LevelBars(context: Context) : View(context) {
    private val levels = ArrayDeque<Double>()
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = context.getColor(R.color.night_ink) }

    fun add(dbfs: Double) {
        levels.addLast(dbfs)
        while (levels.size > BARS) levels.removeFirst()
        invalidate()
    }

    fun clear() {
        levels.clear()
        invalidate()
    }

    override fun onDraw(canvas: Canvas) {
        val step = width / BARS.toFloat()
        val mid = height / 2f
        val dot = Brand.dp(context, 3).toFloat()
        // Scaled to what was heard in the last minute, because bedrooms differ a lot in level.
        val lo = (levels.minOrNull() ?: -90.0)
        val span = ((levels.maxOrNull() ?: -20.0) - lo).coerceAtLeast(20.0)
        for (i in 0 until BARS) {
            val v = levels.getOrNull(i - (BARS - levels.size))
            val h = if (v == null) dot else (dot + ((v - lo) / span) * (height - dot)).toFloat()
            canvas.drawRect(i * step, mid - h / 2, i * step + step * 0.62f, mid + h / 2, paint)
        }
    }

    private companion object { const val BARS = 60 }
}

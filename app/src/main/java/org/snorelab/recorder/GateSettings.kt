package org.snorelab.recorder

import android.content.Context

/** Silence gate options, stored next to the other app settings. Read once when a recording starts. */
object GateSettings {
    private const val PREFS = "snorelab"
    private const val KEY_ON = "gate_enabled"

    private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun enabled(ctx: Context): Boolean = prefs(ctx).getBoolean(KEY_ON, false)

    fun setEnabled(ctx: Context, on: Boolean) {
        prefs(ctx).edit().putBoolean(KEY_ON, on).apply()
    }

    fun load(ctx: Context): GateParams {
        val p = prefs(ctx)
        fun d(key: String, def: Double) = p.getString("gate_$key", null)?.toDoubleOrNull() ?: def
        val x = DEFAULT_GATE
        return GateParams(
            if (p.getString("gate_mode", null) == "absolute") "absolute" else "relative",
            d("thresholdDb", x.thresholdDb), d("hysteresisDb", x.hysteresisDb),
            d("floorPercentile", x.floorPercentile), d("floorWindowS", x.floorWindowS),
            d("minActiveMs", x.minActiveMs), d("preRollS", x.preRollS), d("postRollS", x.postRollS),
            d("minGapS", x.minGapS),
        ).coerced()
    }

    fun save(ctx: Context, g: GateParams) {
        prefs(ctx).edit()
            .putString("gate_mode", g.mode)
            .putString("gate_thresholdDb", g.thresholdDb.toString())
            .putString("gate_hysteresisDb", g.hysteresisDb.toString())
            .putString("gate_floorPercentile", g.floorPercentile.toString())
            .putString("gate_floorWindowS", g.floorWindowS.toString())
            .putString("gate_minActiveMs", g.minActiveMs.toString())
            .putString("gate_preRollS", g.preRollS.toString())
            .putString("gate_postRollS", g.postRollS.toString())
            .putString("gate_minGapS", g.minGapS.toString())
            .apply()
    }
}

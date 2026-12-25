package org.snorelab.recorder

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class SilenceGateTest {
    private val vectors: JSONObject by lazy {
        val f = listOf("../shared/gate-vectors.json", "shared/gate-vectors.json").map { File(it) }.first { it.exists() }
        JSONObject(f.readText())
    }

    private fun params(o: JSONObject) = GateParams(
        o.getString("mode"), o.getDouble("thresholdDb"), o.getDouble("hysteresisDb"), o.getDouble("floorPercentile"),
        o.getDouble("floorWindowS"), o.getDouble("minActiveMs"), o.getDouble("preRollS"), o.getDouble("postRollS"),
        o.getDouble("minGapS"),
    )

    private fun levels(a: JSONArray) = IntArray(a.length()) { a.getInt(it) }

    private fun ranges(kept: List<Int>): List<List<Int>> {
        val out = ArrayList<MutableList<Int>>()
        for (i in kept.sorted()) {
            if (out.isNotEmpty() && out.last()[1] == i) out.last()[1] = i + 1 else out.add(mutableListOf(i, i + 1))
        }
        return out
    }

    private fun run(lv: IntArray, p: GateParams, order: MutableList<Int> = ArrayList()): Pair<List<Int>, Long> {
        val g = SilenceGate(p)
        val empty = ByteArray(0)
        for (i in lv.indices) for (f in g.pushLevel(lv[i], GateFrame(i, empty, 0))) order.add(f.index)
        for (f in g.flush()) order.add(f.index)
        assertNull(g.failure)
        return Pair(order, g.openAtSum)
    }

    @Test fun matchesSharedVectors() {
        val cases = vectors.getJSONArray("cases")
        assertTrue(cases.length() > 0)
        for (c in 0 until cases.length()) {
            val case = cases.getJSONObject(c)
            val lv = levels(vectors.getJSONObject("levels").getJSONArray(case.getString("levels")))
            val order = ArrayList<Int>()
            val (kept, sum) = run(lv, params(case.getJSONObject("params")), order)
            val want = case.getJSONArray("keep")
            val wantRanges = (0 until want.length()).map { listOf(want.getJSONArray(it).getInt(0), want.getJSONArray(it).getInt(1)) }
            assertEquals(case.getString("name"), wantRanges, ranges(kept))
            assertEquals(case.getString("name") + " openAtSum", case.getLong("openAtSum"), sum)
            assertEquals(case.getString("name") + " order and no duplicates", kept.sorted(), kept)
        }
    }

    @Test fun pendingBufferStaysBounded() {
        val p = DEFAULT_GATE
        val g = SilenceGate(p)
        val f = GateFrame(0, ByteArray(0), 0)
        var maxHeld = 0
        for (i in 0 until 20000) {
            g.pushLevel(-900, f)
            maxHeld = maxOf(maxHeld, g.held)
        }
        assertTrue("held $maxHeld", maxHeld <= 150 + 20 + 2 + 5)
    }

    @Test fun pcmLevelMatchesDefinition() {
        val pcm = ByteArray(FRAME_BYTES)
        for (k in 0 until FRAME_SAMPLES) { val s = 3277; pcm[2 * k] = (s and 0xFF).toByte(); pcm[2 * k + 1] = (s shr 8).toByte() }
        assertEquals(-200, pcmLevel(pcm, FRAME_BYTES)) // 3277/32768 = 0.1 -> -20 dBFS
        assertEquals(-1200, frameLevel(0.0))
        assertEquals(0, frameLevel(2.0))
    }

    @Test fun streamingBytesMatchLevels() {
        // A loud burst in quiet noise, fed in odd-sized pieces, must give the same frames as the level API.
        val rnd = java.util.Random(1)
        val n = 3000
        val pcm = ByteArray(n * FRAME_BYTES)
        for (k in 0 until n * FRAME_SAMPLES) {
            val burst = (k / FRAME_SAMPLES) in 1000..1100
            val s = (rnd.nextGaussian() * (if (burst) 3000 else 20)).toInt().coerceIn(-32768, 32767)
            pcm[2 * k] = (s and 0xFF).toByte(); pcm[2 * k + 1] = (s shr 8).toByte()
        }
        val lv = IntArray(n) { pcmLevel(pcm.copyOfRange(it * FRAME_BYTES, (it + 1) * FRAME_BYTES), FRAME_BYTES) }
        val want = run(lv, DEFAULT_GATE).first
        val g = SilenceGate(DEFAULT_GATE)
        val got = ArrayList<Int>()
        var off = 0
        var step = 1000
        while (off < pcm.size) {
            val len = minOf(step, pcm.size - off)
            val chunk = pcm.copyOfRange(off, off + len)
            g.push(chunk, len).forEach { got.add(it.index); assertEquals(FRAME_BYTES, it.len) }
            off += len
            step = if (step == 1000) 3200 else 1000
        }
        g.finish().forEach { got.add(it.index) }
        assertEquals(want, got)
        assertTrue(got.size < n)
    }
}

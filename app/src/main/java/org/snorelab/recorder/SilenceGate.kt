package org.snorelab.recorder

import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.min

/** Same names and meaning as GateParams in lab/src/types.ts. Levels are in dB. */
data class GateParams(
    val mode: String = "relative", // "relative" or "absolute"
    val thresholdDb: Double = 8.0,
    val hysteresisDb: Double = 3.0,
    val floorPercentile: Double = 10.0,
    val floorWindowS: Double = 120.0,
    val minActiveMs: Double = 200.0,
    val preRollS: Double = 2.0,
    val postRollS: Double = 5.0,
    val minGapS: Double = 15.0,
) {
    /** Clamps to the ranges the recorder accepts (keeps the pending buffer small). */
    fun coerced(): GateParams = GateParams(
        if (mode == "absolute") "absolute" else "relative",
        thresholdDb.coerceIn(GateLimits.threshold(mode)),
        hysteresisDb.coerceIn(GateLimits.HYSTERESIS),
        floorPercentile.coerceIn(GateLimits.PERCENTILE),
        floorWindowS.coerceIn(GateLimits.WINDOW),
        minActiveMs.coerceIn(GateLimits.MIN_ACTIVE),
        preRollS.coerceIn(GateLimits.PRE_ROLL),
        postRollS.coerceIn(GateLimits.POST_ROLL),
        minGapS.coerceIn(GateLimits.MIN_GAP),
    )
}

object GateLimits {
    val HYSTERESIS = 0.0..30.0
    val PERCENTILE = 1.0..99.0
    val WINDOW = 10.0..600.0
    val MIN_ACTIVE = 100.0..5000.0
    val PRE_ROLL = 0.0..30.0
    val POST_ROLL = 0.0..120.0
    val MIN_GAP = 0.0..300.0
    fun threshold(mode: String): ClosedFloatingPointRange<Double> =
        if (mode == "absolute") -120.0..0.0 else 0.0..40.0
}

val DEFAULT_GATE = GateParams()

const val FRAME_SAMPLES = 1600 // 100 ms at 16 kHz
const val FRAME_BYTES = FRAME_SAMPLES * 2
private const val MIN_LEVEL = -1200 // tenths of dBFS
private const val WARMUP_FRAMES = 100

private fun rnd(x: Double): Int = floor(x + 0.5).toInt()

/** RMS of samples in -1..1 as integer tenths of dBFS in [-1200, 0]. */
fun frameLevel(rms: Double): Int =
    min(0, max(MIN_LEVEL, rnd(200.0 * log10(max(rms, 1e-6)))))

/** Level of [len] bytes of little-endian 16-bit PCM. */
fun pcmLevel(pcm: ByteArray, len: Int): Int {
    val n = len / 2
    var sum = 0.0
    for (k in 0 until n) {
        val s = ((pcm[2 * k + 1].toInt() shl 8) or (pcm[2 * k].toInt() and 0xFF)).toShort() / 32768.0
        sum += s * s
    }
    return frameLevel(Math.sqrt(sum / max(n, 1)))
}

/** One frame of audio; [index] counts 100 ms frames since the gate started (sample position = index * 1600). */
class GateFrame(val index: Int, val pcm: ByteArray, val len: Int)

/**
 * Streaming version of runGate in lab/src/dsp/gate.ts. Same decisions, but frames come out as soon
 * as they are known to be kept. It holds at most preRoll + minGap + minActive frames. Call [finish]
 * when the microphone stops or pauses. Not thread safe. If the gate ever throws internally it keeps
 * everything from then on ([failure] is set) because losing audio is worse than keeping silence.
 */
class SilenceGate(p: GateParams) {
    private val relative = p.mode == "relative"
    private val thr = rnd(p.thresholdDb * 10)
    private val hyst = rnd(p.hysteresisDb * 10)
    private val win = max(1, rnd(p.floorWindowS * 10))
    private val need = max(1, rnd(p.minActiveMs / 100))
    private val pre = rnd(p.preRollS * 10)
    private val post = rnd(p.postRollS * 10)
    private val minGap = rnd(p.minGapS * 10)
    private val percentile = p.floorPercentile

    private val hist = IntArray(-MIN_LEVEL + 1)
    private val ring = ShortArray(if (relative) win else 1)
    private var open = false
    private var above = 0
    private var keptTo = 0 // every frame before this one is decided
    private var frames = 0 // frames seen
    private val pending = ArrayDeque<GateFrame>()
    private val acc = ByteArray(FRAME_BYTES)
    private var accLen = 0
    private var tailKept = false

    /** Sum of opening thresholds so far, for tests against the shared vectors. */
    var openAtSum = 0L
        private set
    /** Frames currently held back. */
    val held: Int get() = pending.size
    var failure: Exception? = null
        private set

    /** Feeds raw bytes (even count); returns the frames that are now known to be kept. */
    fun push(buf: ByteArray, len: Int): List<GateFrame> {
        val out = ArrayList<GateFrame>()
        var off = 0
        while (off < len) {
            val n = min(FRAME_BYTES - accLen, len - off)
            System.arraycopy(buf, off, acc, accLen, n)
            accLen += n
            off += n
            if (accLen == FRAME_BYTES) {
                val f = GateFrame(frames, acc.copyOf(), FRAME_BYTES)
                accLen = 0
                out.addAll(pushLevel(pcmLevel(f.pcm, FRAME_BYTES), f))
            }
        }
        return out
    }

    /** Feeds one frame with its level (tenths of dBFS). */
    fun pushLevel(v: Int, frame: GateFrame): List<GateFrame> {
        val out = ArrayList<GateFrame>(2)
        val i = frames++
        if (failure != null || i < keptTo) out.add(frame) else pending.addLast(frame)
        if (failure != null) return out
        try {
            decide(i, v, out)
        } catch (e: Exception) {
            failure = e
            out.addAll(pending)
            pending.clear()
        }
        return out
    }

    private fun decide(i: Int, v: Int, out: MutableList<GateFrame>) {
        var on = thr
        if (relative) {
            hist[v - MIN_LEVEL]++
            if (i >= win) hist[ring[i % win] - MIN_LEVEL]--
            ring[i % win] = v.toShort()
            val count = min(i + 1, win)
            val rank = max(1, ceil(percentile * count / 100.0).toInt())
            var bin = 0
            var seen = hist[0]
            while (seen < rank) {
                bin++
                seen += hist[bin]
            }
            on = bin + MIN_LEVEL + thr
        }
        openAtSum += on
        val warm = relative && i < WARMUP_FRAMES
        above = if (v >= on || warm) above + 1 else 0
        if (open) open = v >= on - hyst || warm
        if (!open && above >= need) open = true
        if (open) {
            keepRange(i - (if (above >= need) above - 1 else 0) - pre, i + 1 + post, out)
        } else if (pending.isNotEmpty() && i - keptTo >= minGap + pre + need - 2) {
            // The next range starts at least minGap after keptTo, so older frames are certainly dropped.
            val first = i - need - pre - 1
            while (pending.isNotEmpty() && pending.first().index < first) pending.removeFirst()
        }
    }

    private fun keepRange(from0: Int, to: Int, out: MutableList<GateFrame>) {
        var from = max(from0, keptTo)
        if (from - keptTo < minGap) from = keptTo
        while (pending.isNotEmpty()) {
            val f = pending.removeFirst()
            if (f.index >= from) out.add(f)
        }
        keptTo = max(keptTo, to)
    }

    /** Ends the stream: applies the "short gap at the end is kept" rule to the frames still held. */
    fun flush(): List<GateFrame> {
        val out = ArrayList<GateFrame>()
        tailKept = pending.isNotEmpty() && frames - keptTo < minGap
        if (tailKept) out.addAll(pending)
        pending.clear()
        return out
    }

    /** [flush] plus the last partial frame, if it belongs to a kept stretch. */
    fun finish(): List<GateFrame> {
        val out = ArrayList(flush())
        if (accLen > 0) {
            if (frames < keptTo || tailKept || failure != null) out.add(GateFrame(frames, acc.copyOf(accLen), accLen))
            accLen = 0
        }
        return out
    }

    /** Everything still held, kept or not (used when something went wrong). */
    fun dumpAll(): List<GateFrame> {
        val out = ArrayList<GateFrame>(pending)
        if (accLen > 0) out.add(GateFrame(frames, acc.copyOf(accLen), accLen))
        pending.clear()
        accLen = 0
        return out
    }
}

package org.snorelab.recorder

import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.media.MediaMuxer
import java.io.File

/**
 * Encodes 16-bit mono PCM into one file.
 * Preferred: Opus in Ogg (16 kbps). Fallback: AAC-LC in MP4 (24 kbps) for devices without an Opus encoder.
 */
class SegmentWriter(val file: File, val isOpus: Boolean) {

    private val codec: MediaCodec = createCodec()
    private val muxer: MediaMuxer = try {
        MediaMuxer(
            file.absolutePath,
            if (isOpus) MediaMuxer.OutputFormat.MUXER_OUTPUT_OGG
            else MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4
        )
    } catch (e: Exception) {
        try { codec.stop() } catch (e: Exception) {}
        codec.release()
        throw e
    }

    private val info = MediaCodec.BufferInfo()
    private var track = -1
    private var muxerStarted = false
    private var samplesWritten = 0L
    private var closed = false

    private fun createCodec(): MediaCodec {
        val mime = if (isOpus) MediaFormat.MIMETYPE_AUDIO_OPUS else MediaFormat.MIMETYPE_AUDIO_AAC
        val fmt = MediaFormat.createAudioFormat(mime, RecorderService.SAMPLE_RATE, 1)
        fmt.setInteger(MediaFormat.KEY_BIT_RATE, if (isOpus) RecorderService.OPUS_BITRATE else RecorderService.AAC_BITRATE)
        if (!isOpus) {
            fmt.setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC)
            fmt.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 16384)
        }
        val c = MediaCodec.createEncoderByType(mime)
        try {
            c.configure(fmt, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            c.start()
        } catch (e: Exception) {
            c.release()
            throw e
        }
        return c
    }

    /** [pcm] holds little-endian 16-bit samples; [len] is in bytes and must be even. */
    fun write(pcm: ByteArray, len: Int) {
        var off = 0
        var stalls = 0
        while (off < len) {
            val idx = codec.dequeueInputBuffer(10_000)
            if (idx >= 0) {
                val buf = codec.getInputBuffer(idx)!!
                buf.clear()
                val n = minOf(buf.remaining(), len - off) and 1.inv()
                if (n <= 0) throw IllegalStateException("encoder input buffer too small")
                buf.put(pcm, off, n)
                codec.queueInputBuffer(idx, 0, n, ptsUs(), 0)
                off += n
                samplesWritten += n / 2
                stalls = 0
            } else if (++stalls > 500) {
                throw IllegalStateException("encoder stalled")
            }
            drain(false)
        }
    }

    private fun ptsUs(): Long = samplesWritten * 1_000_000L / RecorderService.SAMPLE_RATE

    private fun drain(untilEos: Boolean) {
        var tries = 0
        while (true) {
            val idx = codec.dequeueOutputBuffer(info, if (untilEos) 10_000L else 0L)
            if (idx == MediaCodec.INFO_TRY_AGAIN_LATER) {
                if (!untilEos || ++tries > 300) return
            } else if (idx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                if (!muxerStarted) {
                    track = muxer.addTrack(codec.outputFormat)
                    muxer.start()
                    muxerStarted = true
                }
            } else if (idx >= 0) {
                val out = codec.getOutputBuffer(idx)
                if (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0) info.size = 0
                if (out != null && info.size > 0 && muxerStarted) {
                    out.position(info.offset)
                    out.limit(info.offset + info.size)
                    muxer.writeSampleData(track, out, info)
                }
                codec.releaseOutputBuffer(idx, false)
                if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) return
            }
        }
    }

    fun close() {
        if (closed) return
        closed = true
        try {
            var idx = -1
            var tries = 0
            while (idx < 0 && tries++ < 100) {
                idx = codec.dequeueInputBuffer(10_000)
                if (idx < 0) drain(false)
            }
            if (idx >= 0) {
                codec.queueInputBuffer(idx, 0, 0, ptsUs(), MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                drain(true)
            }
        } catch (e: Exception) {
            // best effort: still try to finalize the file below
        }
        try { codec.stop() } catch (e: Exception) {}
        try { codec.release() } catch (e: Exception) {}
        try { if (muxerStarted) muxer.stop() } catch (e: Exception) {}
        try { muxer.release() } catch (e: Exception) {}
    }
}

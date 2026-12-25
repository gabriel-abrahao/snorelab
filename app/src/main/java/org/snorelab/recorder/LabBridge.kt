package org.snorelab.recorder

import android.app.AlertDialog
import android.util.Base64
import android.webkit.JavascriptInterface
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** A finished temp file waiting for the user to pick where to save it. */
class SaveJob(val name: String, val mime: String, val file: File)

/**
 * Exposed to the lab page as `SnoreLabNative`. Methods run on a WebView binder thread, not the UI thread.
 * Every call is refused unless the page currently shown is on the lab origin.
 */
class LabBridge(private val act: LabActivity) {
    private class Open(val job: SaveJob, val out: OutputStream) {
        var bytes = 0L
    }

    private val open = ConcurrentHashMap<String, Open>()

    companion object {
        private const val MAX_OPEN = 4
        private const val MAX_BYTES = 4L shl 30
        private val MIME = Regex("^[a-z0-9][a-z0-9.+-]*/[a-z0-9][a-z0-9.+-]*$")

        fun cleanName(name: String?): String {
            val n = (name ?: "").map { if (it.isLetterOrDigit() || it in "._- ()") it else '_' }
                .joinToString("").trim().trimStart('.').takeLast(100)
            return n.ifEmpty { "snorelab.bin" }
        }

        fun cleanMime(mime: String?): String {
            val m = (mime ?: "").lowercase().trim()
            return if (MIME.matches(m)) m else "application/octet-stream"
        }
    }

    @JavascriptInterface
    fun version(): String = try {
        "android-" + (act.packageManager.getPackageInfo(act.packageName, 0).versionName ?: "")
    } catch (e: Exception) {
        "android"
    }

    /** Starts a save. Returns a token, or an empty string if refused. */
    @JavascriptInterface
    fun saveBegin(name: String?, mime: String?): String {
        if (!act.trusted() || open.size >= MAX_OPEN) return ""
        return try {
            val dir = File(act.cacheDir, "labsave")
            dir.mkdirs()
            val token = UUID.randomUUID().toString()
            val f = File(dir, "$token.tmp")
            open[token] = Open(SaveJob(cleanName(name), cleanMime(mime), f), FileOutputStream(f))
            token
        } catch (e: Exception) {
            ""
        }
    }

    /** Appends base64 data. Returns false (and discards the save) on any problem. */
    @JavascriptInterface
    fun saveChunk(token: String?, base64: String?): Boolean {
        if (!act.trusted() || token == null || base64 == null) return false
        val o = open[token] ?: return false
        return try {
            val data = Base64.decode(base64, Base64.DEFAULT)
            synchronized(o) {
                if (o.bytes + data.size > MAX_BYTES) throw IllegalStateException("too large")
                o.out.write(data)
                o.bytes += data.size
            }
            true
        } catch (e: Exception) {
            abort(token)
            false
        }
    }

    /** Finishes the save and opens the system "save as" dialog. */
    @JavascriptInterface
    fun saveEnd(token: String?): Boolean {
        if (!act.trusted() || token == null) return false
        val o = open.remove(token) ?: return false
        return try {
            synchronized(o) { o.out.close() }
            act.runOnUiThread { act.startSave(o.job) }
            true
        } catch (e: Exception) {
            o.job.file.delete()
            false
        }
    }

    /** Asks the user on the phone, then deletes the night folder. Refused for the night being recorded. */
    @JavascriptInterface
    fun deleteNight(id: String?): Boolean {
        if (!act.trusted() || id == null || !LabRequests.validName(id)) return false
        val night = Storage.nights(act).firstOrNull { it.name == id } ?: return false
        if (recording(id)) return false
        if (!confirm(id)) return false
        if (recording(id)) return false
        return try { night.deleteRecursively() } catch (e: Exception) { false }
    }

    private fun recording(id: String) =
        RecorderService.state != RecorderService.State.IDLE && RecorderService.sessionName == id

    private fun confirm(id: String): Boolean {
        val latch = CountDownLatch(1)
        val yes = AtomicBoolean(false)
        act.runOnUiThread {
            if (act.isFinishing || act.isDestroyed) {
                latch.countDown()
            } else {
                try {
                    AlertDialog.Builder(act)
                        .setTitle("Delete this recording?")
                        .setMessage("$id will be deleted from this phone. This cannot be undone.")
                        .setPositiveButton("Delete") { _, _ -> yes.set(true) }
                        .setNegativeButton("Cancel", null)
                        .setOnDismissListener { latch.countDown() }
                        .show()
                } catch (e: Exception) {
                    latch.countDown()
                }
            }
        }
        return try {
            latch.await(5, TimeUnit.MINUTES) && yes.get()
        } catch (e: InterruptedException) {
            false
        }
    }

    private fun abort(token: String) {
        val o = open.remove(token) ?: return
        try { o.out.close() } catch (e: Exception) {}
        o.job.file.delete()
    }

    /** Drops unfinished saves (activity is going away). */
    fun abortAll() {
        for (t in open.keys.toList()) abort(t)
    }
}

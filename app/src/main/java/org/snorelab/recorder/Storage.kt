package org.snorelab.recorder

import android.content.Context
import android.os.Environment
import java.io.File
import java.io.OutputStream
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

/**
 * Where recordings live. Default is the app's own folder; optionally Download/SnoreLab, which file
 * managers can browse (and so can any other app with access to shared storage).
 */
object Storage {
    private const val PREFS = "snorelab"
    private const val KEY_SHARED = "shared_folder"
    const val SHARED_LABEL = "Download/SnoreLab"

    fun useShared(ctx: Context): Boolean =
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY_SHARED, false)

    fun setUseShared(ctx: Context, value: Boolean) {
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(KEY_SHARED, value).apply()
    }

    private fun privateDir(ctx: Context): File =
        File(ctx.getExternalFilesDir(null) ?: ctx.filesDir, "nights")

    private fun sharedDir(): File =
        File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "SnoreLab")

    /** Folder for a new recording, and whether the shared folder was wanted but not writable. */
    fun recordingRoot(ctx: Context): Pair<File, Boolean> {
        if (useShared(ctx)) {
            val dir = sharedDir()
            if (canWrite(dir)) {
                // Keeps the recordings out of music players; not essential if refused.
                runCatching { File(dir, ".nomedia").createNewFile() }
                return Pair(dir, false)
            }
        }
        return Pair(privateDir(ctx).also { it.mkdirs() }, useShared(ctx))
    }

    private fun canWrite(dir: File): Boolean = runCatching {
        dir.mkdirs()
        val probe = File(dir, "probe_${System.currentTimeMillis()}.ogg")
        probe.writeBytes(byteArrayOf(0))
        probe.delete()
        true
    }.getOrDefault(false)

    /** Recordings from both folders, newest first. */
    fun nights(ctx: Context): List<File> =
        listOf(privateDir(ctx), sharedDir())
            .flatMap { root -> root.listFiles { f -> f.isDirectory }?.toList() ?: emptyList() }
            .sortedByDescending { it.name }

    fun isShared(night: File): Boolean = night.parentFile == sharedDir()

    fun zip(night: File, out: OutputStream) {
        ZipOutputStream(out.buffered()).use { z ->
            z.setLevel(1) // audio is already compressed
            night.listFiles { f -> f.isFile }?.sortedBy { it.name }?.forEach { f ->
                z.putNextEntry(ZipEntry("${night.name}/${f.name}"))
                f.inputStream().use { it.copyTo(z) }
                z.closeEntry()
            }
        }
    }
}

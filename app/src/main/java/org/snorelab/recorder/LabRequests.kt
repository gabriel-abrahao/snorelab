package org.snorelab.recorder

import android.content.Context
import android.content.res.AssetManager
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import androidx.webkit.WebViewAssetLoader
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.io.InputStream

/**
 * Everything the lab WebView may load. https://appassets.androidplatform.net/lab/... comes from the app
 * assets, /native/... from the recordings (read only), and every other http(s) request is refused.
 * The WebView holds the INTERNET permission only so WebRTC works; this class is what keeps it from
 * fetching anything from the network.
 */
class LabRequests(context: Context) {
    companion object {
        const val HOST = "appassets.androidplatform.net"
        const val ORIGIN = "https://$HOST"
        const val START_URL = "$ORIGIN/lab/index.html"
        private val NAME = Regex("^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$")

        fun validName(s: String): Boolean = NAME.matches(s) && !s.contains("..")

        fun mimeFor(name: String): String = when (name.substringAfterLast('.', "").lowercase()) {
            "html", "htm" -> "text/html"
            "js", "mjs" -> "text/javascript"
            "css" -> "text/css"
            "json", "map" -> "application/json"
            "webmanifest" -> "application/manifest+json"
            "wasm" -> "application/wasm"
            "onnx", "bin" -> "application/octet-stream"
            "svg" -> "image/svg+xml"
            "png" -> "image/png"
            "jpg", "jpeg" -> "image/jpeg"
            "webp" -> "image/webp"
            "ico" -> "image/x-icon"
            "woff2" -> "font/woff2"
            "woff" -> "font/woff"
            "ogg", "opus", "oga" -> "audio/ogg"
            "m4a" -> "audio/mp4"
            "csv" -> "text/csv"
            "txt", "log" -> "text/plain"
            "zip" -> "application/zip"
            else -> "application/octet-stream"
        }

        fun isText(mime: String) =
            mime.startsWith("text/") || mime == "application/json" || mime == "application/manifest+json" ||
                mime == "text/javascript" || mime == "image/svg+xml"

        private fun reason(code: Int) = when (code) {
            200 -> "OK"
            206 -> "Partial Content"
            403 -> "Forbidden"
            404 -> "Not Found"
            405 -> "Method Not Allowed"
            416 -> "Range Not Satisfiable"
            else -> "Error"
        }

        fun status(code: Int, extra: Map<String, String> = emptyMap()): WebResourceResponse =
            WebResourceResponse(
                "text/plain", "utf-8", code, reason(code),
                mapOf("Cache-Control" to "no-store") + extra, ByteArrayInputStream(ByteArray(0))
            )
    }

    private val appContext = context.applicationContext

    /** Serves /lab/<path> from assets/lab/<path>. */
    private class LabAssets(private val assets: AssetManager) : WebViewAssetLoader.PathHandler {
        override fun handle(path: String): WebResourceResponse? {
            var p = path
            if (p.isEmpty() || p.endsWith("/")) p += "index.html"
            if (p.contains('\\') || p.contains('\u0000') || p.split('/').any { it == ".." || it == "." || it.isEmpty() }) {
                return null
            }
            val stream = try {
                assets.open("lab/$p", AssetManager.ACCESS_STREAMING)
            } catch (e: IOException) {
                return null
            }
            val mime = mimeFor(p)
            // Cross-origin isolation (SharedArrayBuffer for threaded WASM). Everything is same origin.
            val headers = mapOf(
                "Cross-Origin-Opener-Policy" to "same-origin",
                "Cross-Origin-Embedder-Policy" to "require-corp",
                "Cross-Origin-Resource-Policy" to "same-origin",
            )
            return WebResourceResponse(mime, if (isText(mime)) "utf-8" else null, 200, "OK", headers, stream)
        }
    }

    private val loader = WebViewAssetLoader.Builder()
        .setDomain(HOST)
        .addPathHandler("/lab/", LabAssets(appContext.assets))
        .build()

    /** Null means "let the WebView handle it" (data:, blob:, and so on); anything else is the final answer. */
    fun intercept(req: WebResourceRequest?): WebResourceResponse? {
        if (req == null) return null
        val url = req.url
        val scheme = url.scheme?.lowercase()
        if (scheme != "http" && scheme != "https") return null
        val own = scheme == "https" && url.host == HOST && (url.port == -1 || url.port == 443)
        if (!own) return status(403)
        if (req.method != "GET" && req.method != "HEAD") return status(405)
        val path = url.path ?: ""
        if (path.startsWith("/native/")) return nativeResponse(path.removePrefix("/native/"), req)
        return loader.shouldInterceptRequest(url) ?: status(404)
    }

    // ---- /native ---------------------------------------------------------------------------

    private fun nativeResponse(path: String, req: WebResourceRequest): WebResourceResponse {
        if (path == "nights.json") return nightsJson()
        val parts = path.split('/')
        if (parts.size != 3 || parts[0] != "nights") return status(404)
        val file = resolveNightFile(appContext, parts[1], parts[2]) ?: return status(404)
        return serve(file, req)
    }

    private fun nightsJson(): WebResourceResponse {
        val arr = JSONArray()
        for (night in Storage.nights(appContext)) {
            if (!validName(night.name)) continue
            val files = JSONArray()
            for (f in (night.listFiles() ?: emptyArray()).sortedBy { it.name }) {
                if (f.isFile && validName(f.name)) files.put(JSONObject().put("name", f.name).put("size", f.length()))
            }
            val recording = RecorderService.state != RecorderService.State.IDLE &&
                RecorderService.sessionName == night.name
            arr.put(JSONObject().put("id", night.name).put("files", files).put("recording", recording))
        }
        val bytes = arr.toString().toByteArray(Charsets.UTF_8)
        return WebResourceResponse(
            "application/json", "utf-8", 200, "OK",
            mapOf("Cache-Control" to "no-store", "Content-Length" to bytes.size.toString()),
            ByteArrayInputStream(bytes)
        )
    }

    private fun serve(file: File, req: WebResourceRequest): WebResourceResponse {
        val len = file.length()
        var start = 0L
        var end = len - 1
        var partial = false
        val range = req.requestHeaders?.entries?.firstOrNull { it.key.equals("range", true) }?.value
        if (range != null && len > 0) {
            val m = Regex("^bytes=(\\d*)-(\\d*)$").matchEntire(range.trim())
            if (m != null) {
                val a = m.groupValues[1].toLongOrNull()
                val b = m.groupValues[2].toLongOrNull()
                if (a == null && b == null) return status(416, mapOf("Content-Range" to "bytes */$len"))
                if (a == null) {
                    start = maxOf(0L, len - b!!)
                } else {
                    start = a
                    if (b != null) end = minOf(b, len - 1)
                }
                if (start > end || start >= len) return status(416, mapOf("Content-Range" to "bytes */$len"))
                partial = true
            }
        }
        val count = if (len == 0L) 0L else end - start + 1
        val stream = try {
            val fis = FileInputStream(file)
            if (start > 0) fis.channel.position(start)
            Bounded(fis, count)
        } catch (e: IOException) {
            return status(404)
        }
        val headers = HashMap<String, String>()
        headers["Cache-Control"] = "no-store"
        headers["Accept-Ranges"] = "bytes"
        headers["Content-Length"] = count.toString()
        if (partial) headers["Content-Range"] = "bytes $start-$end/$len"
        return WebResourceResponse(
            mimeFor(file.name), null, if (partial) 206 else 200, if (partial) "Partial Content" else "OK", headers, stream
        )
    }

    /** Reads at most [left] bytes, so a file that grows while it is being served keeps its announced length. */
    private class Bounded(private val s: FileInputStream, private var left: Long) : InputStream() {
        override fun read(): Int {
            if (left <= 0) return -1
            val b = s.read()
            if (b >= 0) left--
            return b
        }

        override fun read(b: ByteArray, off: Int, len: Int): Int {
            if (left <= 0) return -1
            val n = s.read(b, off, minOf(len.toLong(), left).toInt())
            if (n > 0) left -= n
            return n
        }

        override fun close() = s.close()
    }
}

/** A regular file in a known recording folder, or null. Names are checked strictly; no path is ever joined from user text. */
fun resolveNightFile(ctx: Context, id: String, name: String): File? {
    if (!LabRequests.validName(id) || !LabRequests.validName(name)) return null
    val night = Storage.nights(ctx).firstOrNull { it.name == id } ?: return null
    val f = File(night, name)
    return try {
        val dir = night.canonicalFile
        val c = f.canonicalFile
        if (f.isFile && c.parentFile == dir) c else null
    } catch (e: IOException) {
        null
    }
}

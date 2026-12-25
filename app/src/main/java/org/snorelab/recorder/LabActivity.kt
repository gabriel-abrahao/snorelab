package org.snorelab.recorder

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ServiceWorkerClient
import android.webkit.ServiceWorkerController
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.TextView
import android.widget.Toast
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import java.io.File
import java.io.IOException
import kotlin.concurrent.thread

/**
 * Shows the lab web build (assets/lab) in a WebView on https://appassets.androidplatform.net/.
 * Only that origin may load, navigate or reach the native bridge. See [LabRequests] and [LabBridge].
 */
class LabActivity : Activity() {

    companion object {
        private const val REQ_SAVE = 11
        private const val REQ_FILES = 12
        private const val REQ_CAMERA = 13
        private const val MAX_CRASHES = 3
    }

    private lateinit var container: FrameLayout
    private lateinit var requests: LabRequests
    private val bridge = LabBridge(this)
    private val handler = Handler(Looper.getMainLooper())
    private var web: WebView? = null
    private var crashes = 0
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var pendingPermission: PermissionRequest? = null
    private var pendingSave: SaveJob? = null

    /** True while the page on screen is on the lab origin. Read from binder threads. */
    @Volatile private var pageOk = false

    fun trusted(): Boolean = pageOk

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        container = FrameLayout(this)
        setContentView(container)
        ViewCompat.setOnApplyWindowInsetsListener(container) { v, insets ->
            val b = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime())
            v.setPadding(b.left, b.top, b.right, b.bottom)
            insets
        }
        File(cacheDir, "labsave").listFiles()?.forEach { it.delete() } // leftovers of an earlier run
        if (!labPresent()) {
            showMessage(
                "The lab is not part of this build.\n\nBuild the lab (npm run build in lab/) and copy lab/dist to " +
                    "app/src/main/assets/lab before building the app."
            )
            return
        }
        requests = LabRequests(this)
        // Service workers fetch outside the page client, so give them the same rules.
        ServiceWorkerController.getInstance().setServiceWorkerClient(object : ServiceWorkerClient() {
            override fun shouldInterceptRequest(request: WebResourceRequest?): WebResourceResponse? =
                requests.intercept(request)
        })
        buildWeb(savedInstanceState)
    }

    private fun labPresent(): Boolean = try {
        assets.open("lab/index.html").close()
        true
    } catch (e: IOException) {
        false
    }

    private fun showMessage(msg: String) {
        container.removeAllViews()
        container.addView(
            TextView(this).apply {
                text = msg
                textSize = 16f
                gravity = Gravity.CENTER
                setPadding(48, 48, 48, 48)
            },
            FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        )
    }

    private fun isOwn(url: String?): Boolean = url != null && url.startsWith(LabRequests.ORIGIN + "/")

    @SuppressLint("SetJavaScriptEnabled")
    private fun buildWeb(saved: Bundle?) {
        val w = WebView(this)
        w.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true // localStorage and IndexedDB
            allowFileAccess = false
            allowContentAccess = false
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
            setGeolocationEnabled(false)
            safeBrowsingEnabled = false // no lookups at Google
            mediaPlaybackRequiresUserGesture = true
            cacheMode = WebSettings.LOAD_DEFAULT
        }
        w.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest?): WebResourceResponse? =
                requests.intercept(request)

            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                if (request == null) return true
                val url = request.url
                if (isOwn(url.toString())) return false
                val scheme = url.scheme?.lowercase()
                if (request.hasGesture() && (scheme == "http" || scheme == "https" || scheme == "mailto")) {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, url))
                    } catch (e: ActivityNotFoundException) {
                    }
                }
                return true
            }

            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                pageOk = isOwn(url)
            }

            override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
                pageOk = false
                handler.post { restartAfterCrash() }
                return true
            }
        }
        w.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: WebChromeClient.FileChooserParams?
            ): Boolean {
                if (filePathCallback == null || fileChooserParams == null) return false
                fileCallback?.onReceiveValue(null)
                fileCallback = filePathCallback
                try {
                    startActivityForResult(fileChooserParams.createIntent(), REQ_FILES)
                } catch (e: Exception) {
                    fileCallback = null
                    filePathCallback.onReceiveValue(null)
                }
                return true
            }

            override fun onPermissionRequest(request: PermissionRequest?) {
                if (request == null) return
                val o = request.origin
                val ours = o.scheme == "https" && o.host == LabRequests.HOST
                val video = request.resources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)
                if (!ours || !video || !pageOk) {
                    request.deny()
                    return
                }
                if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                    request.grant(arrayOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE))
                } else {
                    pendingPermission?.deny()
                    pendingPermission = request
                    requestPermissions(arrayOf(Manifest.permission.CAMERA), REQ_CAMERA)
                }
            }

            override fun onPermissionRequestCanceled(request: PermissionRequest?) {
                if (request != null && request === pendingPermission) pendingPermission = null
            }
        }
        w.addJavascriptInterface(bridge, "SnoreLabNative")
        container.removeAllViews()
        container.addView(w, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        web = w
        if (saved == null || w.restoreState(saved) == null) w.loadUrl(LabRequests.START_URL)
    }

    private fun restartAfterCrash() {
        if (isFinishing || isDestroyed) return
        web?.let {
            container.removeView(it)
            it.destroy()
        }
        web = null
        if (++crashes > MAX_CRASHES) {
            showMessage("The lab view stopped several times. Close this screen and open it again.")
            return
        }
        Toast.makeText(this, "The lab view was restarted.", Toast.LENGTH_SHORT).show()
        buildWeb(null)
    }

    // ---- lifecycle -------------------------------------------------------------------------

    override fun onResume() {
        super.onResume()
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        web?.onResume()
    }

    override fun onPause() {
        web?.onPause()
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        super.onPause()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web?.saveState(outState)
    }

    @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
    override fun onBackPressed() {
        val w = web
        if (w != null && w.canGoBack()) w.goBack() else super.onBackPressed()
    }

    override fun onDestroy() {
        pageOk = false
        fileCallback?.onReceiveValue(null)
        fileCallback = null
        pendingPermission?.deny()
        pendingPermission = null
        pendingSave?.file?.delete()
        pendingSave = null
        bridge.abortAll()
        web?.let {
            container.removeView(it)
            it.destroy()
        }
        web = null
        super.onDestroy()
    }

    // ---- results ---------------------------------------------------------------------------

    /** Called on the UI thread by the bridge when a save is ready. */
    fun startSave(job: SaveJob) {
        if (isFinishing || isDestroyed || pendingSave != null) {
            job.file.delete()
            return
        }
        val create = Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(job.mime)
            .putExtra(Intent.EXTRA_TITLE, job.name)
        try {
            pendingSave = job
            startActivityForResult(create, REQ_SAVE)
        } catch (e: Exception) {
            pendingSave = null
            job.file.delete()
            Toast.makeText(this, "No app can save files here.", Toast.LENGTH_LONG).show()
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        when (requestCode) {
            REQ_FILES -> {
                val cb = fileCallback
                fileCallback = null
                cb?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data))
            }
            REQ_SAVE -> {
                val job = pendingSave
                pendingSave = null
                val uri = data?.data
                if (job == null) return
                if (resultCode != RESULT_OK || uri == null) {
                    job.file.delete()
                    return
                }
                val app = applicationContext
                thread(name = "snorelab-labsave") {
                    val failure = runCatching {
                        val out = app.contentResolver.openOutputStream(uri) ?: error("cannot open destination")
                        out.use { o -> job.file.inputStream().use { it.copyTo(o) } }
                    }.exceptionOrNull()
                    job.file.delete()
                    handler.post {
                        Toast.makeText(
                            app, if (failure == null) "Saved." else "Save failed: ${failure.message}", Toast.LENGTH_LONG
                        ).show()
                    }
                }
            }
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQ_CAMERA) return
        val req = pendingPermission ?: return
        pendingPermission = null
        if (grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            req.grant(arrayOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE))
        } else {
            req.deny()
        }
    }
}

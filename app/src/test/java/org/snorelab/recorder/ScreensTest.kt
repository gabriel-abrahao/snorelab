package org.snorelab.recorder

import android.app.Activity
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import org.junit.After
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import kotlin.math.abs
import kotlin.math.sin

/** Opens each screen and saves a picture of it in build/screens, so a layout can be checked without a phone. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w412dp-h915dp-port-xhdpi")
class ScreensTest {

    private fun shoot(a: Activity, name: String) {
        val v: View = a.window.decorView
        val w = a.resources.displayMetrics.widthPixels
        val h = a.resources.displayMetrics.heightPixels
        v.measure(View.MeasureSpec.makeMeasureSpec(w, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(h, View.MeasureSpec.EXACTLY))
        v.layout(0, 0, w, h)
        val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
        v.draw(Canvas(bmp))
        val out = File("build/screens").apply { mkdirs() }.resolve("$name.png")
        out.outputStream().use { bmp.compress(Bitmap.CompressFormat.PNG, 100, it) }
        assertTrue(out.length() > 2000)
    }

    private fun sampleNight(): File {
        val ctx = RuntimeEnvironment.getApplication()
        val dir = File(ctx.getExternalFilesDir(null), "nights/2026-01-02_230400").apply { mkdirs() }
        for (i in 1..3) File(dir, "seg_%04d.ogg".format(i)).writeBytes(ByteArray(1_700_000))
        return dir
    }

    @After fun reset() { RecorderService.state = RecorderService.State.IDLE }

    private fun main(name: String) {
        sampleNight()
        shoot(Robolectric.buildActivity(MainActivity::class.java).setup().get(), name)
    }

    @Test fun idle() = main("main-idle")

    @Test @Config(qualifiers = "+night") fun idleDark() = main("main-idle-dark")

    @Test @Config(fontScale = 1.5f) fun idleLargeText() = main("main-idle-large")

    private fun recording(name: String) {
        RecorderService.state = RecorderService.State.RECORDING
        RecorderService.recordedMsBefore = 11_566_000
        RecorderService.resumedAt = System.currentTimeMillis()
        RecorderService.sessionName = "2026-01-02_230400"
        RecorderService.segmentIndex = 13
        val a = Robolectric.buildActivity(MainActivity::class.java).setup().get()
        val refresh = MainActivity::class.java.getDeclaredMethod("refresh").apply { isAccessible = true }
        for (i in 0 until 60) {
            RecorderService.lastDbfs = -62 + 34 * abs(sin(i * 0.45))
            refresh.invoke(a)
        }
        shoot(a, name)
    }

    @Test fun recording() = recording("main-recording")

    @Test @Config(fontScale = 1.5f) fun recordingLargeText() = recording("main-recording-large")

    @Test fun otherScreens() {
        val i = Intent(RuntimeEnvironment.getApplication(), NightActivity::class.java).putExtra(NightActivity.EXTRA_PATH, sampleNight().absolutePath)
        shoot(Robolectric.buildActivity(NightActivity::class.java, i).setup().get(), "night")
        shoot(Robolectric.buildActivity(GateActivity::class.java).setup().get(), "silence-settings")
    }
}

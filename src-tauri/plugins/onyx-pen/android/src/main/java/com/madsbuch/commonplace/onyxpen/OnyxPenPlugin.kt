package com.madsbuch.commonplace.onyxpen

import android.app.Activity
import android.content.Context
import android.graphics.Rect
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.inputmethod.InputMethodManager
import android.webkit.WebView
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.onyx.android.sdk.api.device.epd.EpdController
import com.onyx.android.sdk.data.note.TouchPoint
import com.onyx.android.sdk.pen.RawInputCallback
import com.onyx.android.sdk.pen.TouchHelper
import com.onyx.android.sdk.pen.data.TouchPointList
import com.onyx.android.sdk.utils.DeviceFeatureUtil
import org.json.JSONArray

/** A rectangle of the web view, in its own pixels. */
@InvokeArg
class RectArg {
    var left: Int = 0
    var top: Int = 0
    var right: Int = 0
    var bottom: Int = 0

    fun rect() = Rect(left, top, right, bottom)
}

/** Where the panel may draw the pen's line, and how. */
@InvokeArg
class LayerArgs {
    var limit: RectArg = RectArg()
    var exclude: List<RectArg> = emptyList()
    /** The line's breadth in the web view's pixels. */
    var strokeWidth: Double = 3.0
    /** ARGB. */
    var color: Long = 0xFF000000
    /** Off while the eraser is picked or something covers the sheet: the pen then reaches the page. */
    var enabled: Boolean = true
}

/**
 * A Boox's own pen layer (DRAW-9). While a drawing is full screen the
 * frontend starts it over the sheet (`begin`): the e-ink panel draws the
 * pen's line itself as the pen moves (Onyx's raw drawing, far sooner than
 * the web view can paint), and each stroke comes to the frontend as the pen
 * lifts ("stroke": its points as `[x, y, pressure, …]` in the web view's
 * pixels, pressure 0 to 1), as do the eraser end's ("erase").
 *
 * While the panel draws, the screen doesn't show what the web view paints;
 * once the frontend has the stroke in its sheet it asks for a `refresh`,
 * which waits until the pen has been up a moment (writing goes on in one
 * go), then lets the panel show the page again, so its line gives way to the
 * sheet's. "state" says whether the panel is drawing, so the frontend draws
 * a stroke itself when it isn't.
 *
 * Everything Onyx's runs inside try/catch: a device where it fails is told
 * as an error, and the frontend draws as on any other device.
 */
@TauriPlugin
class OnyxPenPlugin(private val activity: Activity) : Plugin(activity) {
    private val main = Handler(Looper.getMainLooper())
    private var webView: WebView? = null
    private var helper: TouchHelper? = null
    private var layer: LayerArgs? = null
    private var paused = false
    private var on = false
    private var penDown = false
    private var lastUp = 0L
    private var refreshWanted = false
    private var maxPressure = 0f

    private val refresher = Runnable { refreshNow() }
    private val reopen = Runnable { apply() }

    override fun load(webView: WebView) {
        super.load(webView)
        this.webView = webView
    }

    private fun isBoox(): Boolean {
        val maker = "${Build.MANUFACTURER} ${Build.BRAND}".lowercase()
        return maker.contains("onyx")
    }

    @Command
    fun available(invoke: Invoke) {
        val result = JSObject()
        var available = false
        var reason = "not an Onyx Boox"
        if (isBoox()) {
            try {
                available = DeviceFeatureUtil.hasStylus(activity)
                reason = if (available) "" else "no stylus"
            } catch (error: Throwable) {
                reason = "Onyx's pen SDK: ${error.javaClass.simpleName}: ${error.message}"
            }
        }
        result.put("available", available)
        result.put("reason", reason)
        invoke.resolve(result)
    }

    @Command
    fun begin(invoke: Invoke) {
        val args = invoke.parseArgs(LayerArgs::class.java)
        main.post {
            val view = webView
            if (view == null) {
                invoke.reject("The web view isn't there yet")
                return@post
            }
            try {
                val h = helper ?: TouchHelper.create(view, TouchHelper.FEATURE_SF_TOUCH_RENDER, callback).also { helper = it }
                if (maxPressure <= 0f) maxPressure = try {
                    EpdController.getMaxTouchPressure()
                } catch (error: Throwable) {
                    0f
                }
                layer = args
                configure(h, args)
                if (!h.isRawDrawingCreated) h.openRawDrawing()
                on = false
                apply()
                val location = IntArray(2)
                view.getLocationOnScreen(location)
                val result = JSObject()
                result.put("offsetX", location[0])
                result.put("offsetY", location[1])
                result.put("maxPressure", maxPressure.toDouble())
                invoke.resolve(result)
            } catch (error: Throwable) {
                layer = null
                invoke.reject("Onyx's pen layer: ${error.javaClass.simpleName}: ${error.message}")
            }
        }
    }

    @Command
    fun update(invoke: Invoke) {
        val args = invoke.parseArgs(LayerArgs::class.java)
        main.post {
            val h = helper
            if (h == null || layer == null) {
                invoke.reject("The pen layer isn't started")
                return@post
            }
            try {
                // The panel takes a new place or line only while it isn't drawing.
                if (on) setOn(h, false)
                layer = args
                configure(h, args)
                apply()
                invoke.resolve()
            } catch (error: Throwable) {
                invoke.reject("Onyx's pen layer: ${error.javaClass.simpleName}: ${error.message}")
            }
        }
    }

    @Command
    fun refresh(invoke: Invoke) {
        main.post {
            refreshWanted = true
            scheduleRefresh()
        }
        invoke.resolve()
    }

    @Command
    fun end(invoke: Invoke) {
        main.post {
            layer = null
            refreshWanted = false
            main.removeCallbacks(refresher)
            main.removeCallbacks(reopen)
            val h = helper
            try {
                if (h != null) {
                    setOn(h, false)
                    h.closeRawDrawing()
                }
            } catch (error: Throwable) {
                // Closing what failed to open.
            }
            invoke.resolve()
        }
    }

    /**
     * Puts the keyboard away (DRAW-12): Boox's keyboard writes by hand, and
     * while it's up it takes the pen anywhere on the screen for text, so a
     * drawing never gets the line. The web view's blur alone may leave it up.
     */
    @Command
    fun keyboardAway(invoke: Invoke) {
        main.post {
            try {
                val view = webView
                val keyboard = activity.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
                if (view != null && keyboard != null) keyboard.hideSoftInputFromWindow(view.windowToken, 0)
                invoke.resolve()
            } catch (error: Throwable) {
                invoke.reject("The keyboard stayed: ${error.javaClass.simpleName}: ${error.message}")
            }
        }
    }

    override fun onPause() {
        super.onPause()
        paused = true
        main.removeCallbacks(reopen)
        val h = helper ?: return
        try {
            if (on) setOn(h, false)
        } catch (error: Throwable) {
            // Nothing drawn while away.
        }
    }

    override fun onResume() {
        super.onResume()
        paused = false
        main.removeCallbacks(reopen)
        main.postDelayed(reopen, REOPEN_MS)
    }

    override fun onDestroy() {
        super.onDestroy()
        try {
            helper?.closeRawDrawing()
        } catch (error: Throwable) {
            // Going anyway.
        }
        helper = null
    }

    private fun configure(h: TouchHelper, args: LayerArgs) {
        h.setStrokeWidth(args.strokeWidth.toFloat())
        h.setStrokeColor(args.color.toInt())
        h.setStrokeStyle(TouchHelper.STROKE_STYLE_PENCIL)
        h.setLimitRect(args.limit.rect(), args.exclude.map { it.rect() })
    }

    /** Draws on the panel when the frontend wants it and the app is in front. */
    private fun apply() {
        val h = helper ?: return
        val want = layer?.enabled == true && !paused
        try {
            if (want != on) setOn(h, want)
        } catch (error: Throwable) {
            emitState("Onyx's pen layer: ${error.javaClass.simpleName}: ${error.message}")
        }
    }

    private fun setOn(h: TouchHelper, value: Boolean) {
        h.setRawDrawingEnabled(value)
        on = value
        emitState(null)
    }

    private fun emitState(error: String?) {
        val state = JSObject()
        state.put("on", on)
        if (error != null) state.put("error", error)
        trigger("state", state)
    }

    private fun scheduleRefresh() {
        main.removeCallbacks(refresher)
        if (!refreshWanted || penDown) return
        val wait = (lastUp + IDLE_MS - SystemClock.uptimeMillis()).coerceAtLeast(0L)
        main.postDelayed(refresher, wait)
    }

    /** Lets the panel show the page again (the sheet with its new strokes), then draw on. */
    private fun refreshNow() {
        if (!refreshWanted || penDown) return
        refreshWanted = false
        val h = helper ?: return
        if (!on) return
        try {
            setOn(h, false)
            webView?.invalidate()
            main.removeCallbacks(reopen)
            main.postDelayed(reopen, REOPEN_MS)
        } catch (error: Throwable) {
            emitState("Onyx's pen layer: ${error.javaClass.simpleName}: ${error.message}")
        }
    }

    private fun flat(list: TouchPointList?): JSONArray {
        val out = JSONArray()
        val points = list?.points ?: return out
        val most = if (maxPressure > 0f) maxPressure else DEFAULT_MAX_PRESSURE
        for (p in points) {
            out.put(p.x.toDouble())
            out.put(p.y.toDouble())
            out.put((p.pressure / most).coerceIn(0f, 1f).toDouble())
        }
        return out
    }

    private fun send(event: String, list: TouchPointList?) {
        val points = flat(list)
        main.post {
            val payload = JSObject()
            payload.put("points", points)
            trigger(event, payload)
        }
    }

    private fun down() {
        main.post {
            penDown = true
            main.removeCallbacks(refresher)
            trigger("begin", JSObject())
        }
    }

    private fun up() {
        main.post {
            penDown = false
            lastUp = SystemClock.uptimeMillis()
            scheduleRefresh()
        }
    }

    // Onyx's reader calls these on a thread of its own; what they change is changed on the main thread.
    private val callback = object : RawInputCallback() {
        override fun onBeginRawDrawing(b: Boolean, p: TouchPoint?) = down()

        override fun onEndRawDrawing(b: Boolean, p: TouchPoint?) = up()

        override fun onRawDrawingTouchPointMoveReceived(p: TouchPoint?) {}

        override fun onRawDrawingTouchPointListReceived(list: TouchPointList?) = send("stroke", list)

        override fun onBeginRawErasing(b: Boolean, p: TouchPoint?) = down()

        override fun onEndRawErasing(b: Boolean, p: TouchPoint?) = up()

        override fun onRawErasingTouchPointMoveReceived(p: TouchPoint?) {}

        override fun onRawErasingTouchPointListReceived(list: TouchPointList?) = send("erase", list)
    }

    private companion object {
        /** How long the pen stays up before the panel shows the page again: writing goes on in one go. */
        const val IDLE_MS = 600L
        /** How long the page shows before the panel draws again. */
        const val REOPEN_MS = 150L
        const val DEFAULT_MAX_PRESSURE = 4096f
    }
}

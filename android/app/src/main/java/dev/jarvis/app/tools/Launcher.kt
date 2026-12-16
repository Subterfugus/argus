package dev.jarvis.app.tools

import android.app.ActivityOptions
import android.app.PendingIntent
import android.app.role.RoleManager
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.ColorDrawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import dev.jarvis.app.service.Notifications
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** Tracks whether any Argus UI is visible (set from the process lifecycle observer). */
object AppVisibility {
    @Volatile
    var foreground: Boolean = false
}

/**
 * Starting activities from the background is restricted on Android 10+. Argus is exempt
 * while visible, or while it is the default digital assistant (a system-bound
 * VoiceInteractionService). With "Display over other apps" granted it is exempt too, but on
 * Android 15+ only while one of its overlay windows is actually visible, so [OverlayBridge]
 * shows an invisible 1x1 overlay for the moment of the launch. Otherwise we post a
 * tap-to-continue notification instead of silently failing.
 */
object Launcher {
    fun isAssistant(ctx: Context): Boolean =
        ctx.getSystemService(RoleManager::class.java)?.isRoleHeld(RoleManager.ROLE_ASSISTANT) == true

    enum class Result { STARTED, NOTIFIED, NOT_FOUND }

    fun start(ctx: Context, intent: Intent, what: String): Result {
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val visible = AppVisibility.foreground
        val assistant = !visible && isAssistant(ctx)
        val viaOverlay = !visible && !assistant && Settings.canDrawOverlays(ctx)
        if (!visible && !assistant && !viaOverlay) return notify(ctx, intent, what)
        if (viaOverlay && !OverlayBridge.hold(ctx)) return notify(ctx, intent, what)
        return try {
            val opts = ActivityOptions.makeBasic()
            if (Build.VERSION.SDK_INT >= 34) {
                opts.setPendingIntentBackgroundActivityStartMode(ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOWED)
            }
            ctx.startActivity(intent, opts.toBundle())
            Result.STARTED
        } catch (_: ActivityNotFoundException) {
            Result.NOT_FOUND
        } catch (_: SecurityException) {
            notify(ctx, intent, what)
        } finally {
            if (viaOverlay) OverlayBridge.release()
        }
    }

    private fun notify(ctx: Context, intent: Intent, what: String): Result {
        val pi = PendingIntent.getActivity(
            ctx, what.hashCode(), intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        Notifications.postAction(ctx, title = what, body = "Tap to continue on your phone", intent = pi)
        return Result.NOTIFIED
    }
}

/**
 * A transparent, untouchable 1x1 TYPE_APPLICATION_OVERLAY window. Android 15+ only lets an app
 * with "Display over other apps" start activities from the background while it has a visible
 * overlay window, so [Launcher] holds this open around each background launch. One window is
 * shared by overlapping launches and removed shortly after the last one ends.
 */
object OverlayBridge {
    private const val TAG = "OverlayBridge"
    /** How long to wait for the window to reach the screen before launching anyway. */
    private const val READY_TIMEOUT_MS = 700L
    /** Grace after the first frame so the window manager has marked the surface shown. */
    private const val SETTLE_MS = 60L
    /** Keep the window a little after the launch (the start is checked synchronously; this is margin). */
    private const val LINGER_MS = 1_500L

    private val main = Handler(Looper.getMainLooper())

    // Main-thread state.
    private var view: View? = null
    private var ready = false
    private var holds = 0
    private val waiters = mutableListOf<() -> Unit>()
    private val removeRunnable = Runnable { detach() }

    /**
     * Shows the window (or reuses it) and waits until it has drawn. Returns false when the window
     * couldn't be added, so the caller can fall back. Safe from any thread; it only blocks when
     * called off the main thread. Every successful hold must be paired with [release].
     */
    fun hold(ctx: Context): Boolean {
        val app = ctx.applicationContext
        if (Looper.myLooper() == Looper.getMainLooper()) {
            // Can't wait for a frame on the main thread; the window still helps if it lands in time.
            return attach(app) {}
        }
        val latch = CountDownLatch(1)
        val ok = AtomicBoolean(false)
        main.post {
            val added = attach(app) { latch.countDown() }
            ok.set(added)
            if (!added) latch.countDown()
        }
        val started = SystemClock.uptimeMillis()
        if (!latch.await(READY_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
            Log.i(TAG, "overlay not drawn after ${SystemClock.uptimeMillis() - started} ms; launching anyway")
        }
        return ok.get()
    }

    /** Ends one [hold]; the window goes away [LINGER_MS] after the last one ends. */
    fun release() {
        main.post {
            holds = (holds - 1).coerceAtLeast(0)
            if (holds == 0) {
                main.removeCallbacks(removeRunnable)
                main.postDelayed(removeRunnable, LINGER_MS)
            }
        }
    }

    private fun attach(app: Context, onReady: () -> Unit): Boolean {
        main.removeCallbacks(removeRunnable)
        if (view != null) {
            holds++
            if (ready) onReady() else waiters += onReady
            return true
        }
        val wm = app.getSystemService(WindowManager::class.java) ?: return false
        val v = View(app).apply { background = ColorDrawable(Color.TRANSPARENT) }
        val lp = WindowManager.LayoutParams(
            1, 1,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
                WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or
                WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            title = "Argus launch bridge"
        }
        return try {
            wm.addView(v, lp)
            view = v
            ready = false
            holds++
            waiters += onReady
            v.viewTreeObserver.registerFrameCommitCallback {
                main.postDelayed({
                    if (view === v) {
                        ready = true
                        waiters.toList().forEach { it() }
                        waiters.clear()
                    }
                }, SETTLE_MS)
            }
            true
        } catch (e: Exception) {
            // Permission revoked between the check and now, or the window manager refused.
            Log.w(TAG, "couldn't add overlay window", e)
            false
        }
    }

    private fun detach() {
        val v = view ?: return
        view = null
        ready = false
        waiters.toList().forEach { it() }
        waiters.clear()
        runCatching { v.context.getSystemService(WindowManager::class.java)?.removeViewImmediate(v) }
            .onFailure { Log.w(TAG, "couldn't remove overlay window", it) }
    }
}

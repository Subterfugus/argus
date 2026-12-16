package dev.jarvis.app.voice

import android.content.Context
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import android.util.Log
import java.util.concurrent.Executor

/**
 * Listening through a Bluetooth headset's (or car kit's) mic: while Argus listens, the headset is made the phone's
 * communication device, which brings up its hands-free link and, on most phones, routes speech capture to it; it is
 * let go as soon as listening ends, so replies play over the normal media link again. Best effort: Android gives no
 * way to check which mic the recognizer (another app) really used. Never during a call, and only with the setting on.
 */
class HeadsetMic(private val ctx: Context) {
    private val audio: AudioManager? get() = ctx.getSystemService(AudioManager::class.java)
    private var routed = false
    private var listener: AudioManager.OnCommunicationDeviceChangedListener? = null
    private val main = Handler(Looper.getMainLooper())

    /**
     * Routes to the headset if there is one and calls [ready] once its link is up (or after [WAIT_MS]); without one,
     * calls [ready] at once. Main thread.
     */
    fun begin(wanted: Boolean, ready: () -> Unit) {
        release()
        val am = audio
        val devices = runCatching { am?.availableCommunicationDevices }.getOrNull().orEmpty()
        val i = if (am == null) null else HeadsetMicRules.choose(devices.map { it.type }, am.mode, wanted)
        if (am == null || i == null) return ready()
        val device = devices[i]
        if (am.communicationDevice?.id == device.id) return ready() // already there (a call app, or the user's choice)
        var fired = false
        val go = {
            if (!fired) {
                fired = true
                main.removeCallbacksAndMessages(TOKEN)
                ready()
            }
        }
        val l = AudioManager.OnCommunicationDeviceChangedListener { d -> if (d?.id == device.id) main.post(go) }
        val ok = runCatching {
            am.addOnCommunicationDeviceChangedListener(Executor { it.run() }, l)
            am.setCommunicationDevice(device)
        }.onFailure { Log.w(TAG, "headset mic: ${it.message}") }.getOrDefault(false)
        if (!ok) {
            runCatching { am.removeOnCommunicationDeviceChangedListener(l) }
            return ready()
        }
        routed = true
        listener = l
        Log.i(TAG, "listening through ${device.productName}")
        main.postAtTime(go, TOKEN, android.os.SystemClock.uptimeMillis() + WAIT_MS)
    }

    /** Lets the headset go (only if Argus took it). Safe to call any time. */
    fun release() {
        main.removeCallbacksAndMessages(TOKEN)
        val am = audio ?: return
        listener?.let { runCatching { am.removeOnCommunicationDeviceChangedListener(it) } }
        listener = null
        if (routed) runCatching { am.clearCommunicationDevice() }
        routed = false
    }

    private companion object {
        const val TAG = "HeadsetMic"
        /** The hands-free link usually comes up in 0.3–1 s. */
        const val WAIT_MS = 1_500L
        val TOKEN = Any()
    }
}

/** Pure rules (unit-tested). */
object HeadsetMicRules {
    /** Bluetooth hands-free (SCO) and LE Audio headsets. */
    private val HEADSETS = setOf(AudioDeviceInfo.TYPE_BLUETOOTH_SCO, AudioDeviceInfo.TYPE_BLE_HEADSET)

    /** Index of the headset to listen through, or null: the setting is off, a call is on, or there's no headset. */
    fun choose(types: List<Int>, mode: Int, wanted: Boolean): Int? {
        if (!wanted || mode != AudioManager.MODE_NORMAL) return null
        return types.indexOfFirst { it in HEADSETS }.takeIf { it >= 0 }
    }
}

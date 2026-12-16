package dev.jarvis.app.tools

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaPlayer
import android.media.RingtoneManager
import android.os.BatteryManager
import android.os.Handler
import android.os.Looper
import android.os.VibrationEffect
import android.os.VibratorManager
import android.view.KeyEvent
import dev.jarvis.app.offline.MediaAction
import dev.jarvis.app.service.Notifications

/** Flashlight with state tracking through the torch callback. */
class Torch(ctx: Context) {
    private val cm = ctx.getSystemService(CameraManager::class.java)
    private val cameraId: String? = runCatching {
        cm.cameraIdList.firstOrNull { id ->
            val ch = cm.getCameraCharacteristics(id)
            ch.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true &&
                ch.get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_BACK
        } ?: cm.cameraIdList.firstOrNull { cm.getCameraCharacteristics(it).get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true }
    }.getOrNull()

    @Volatile
    var isOn = false
        private set

    init {
        runCatching {
            cm.registerTorchCallback(object : CameraManager.TorchCallback() {
                override fun onTorchModeChanged(id: String, enabled: Boolean) {
                    if (id == cameraId) isOn = enabled
                }
            }, Handler(Looper.getMainLooper()))
        }
    }

    /** [on] null = toggle. Returns a sentence describing the result. */
    fun set(on: Boolean?): Pair<Boolean, String> {
        val id = cameraId ?: return false to "This phone has no flashlight."
        val target = on ?: !isOn
        return runCatching {
            cm.setTorchMode(id, target)
            isOn = target
            true to if (target) "Flashlight on." else "Flashlight off."
        }.getOrElse { false to "Couldn't switch the flashlight — the camera may be in use." }
    }
}

object BatteryInfo {
    fun describe(ctx: Context): String {
        val bm = ctx.getSystemService(BatteryManager::class.java)
        val pct = bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
        val sticky = ctx.registerReceiver(null, android.content.IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val status = sticky?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val plugged = sticky?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0
        val charging = status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL
        val source = when (plugged) {
            BatteryManager.BATTERY_PLUGGED_AC -> "on the charger"
            BatteryManager.BATTERY_PLUGGED_USB -> "over USB"
            BatteryManager.BATTERY_PLUGGED_WIRELESS -> "wirelessly"
            else -> ""
        }
        val sb = StringBuilder("Battery is at $pct%")
        when {
            status == BatteryManager.BATTERY_STATUS_FULL -> sb.append(", fully charged")
            charging -> {
                sb.append(" and charging")
                if (source.isNotEmpty()) sb.append(" ").append(source)
                val remaining = bm.computeChargeTimeRemaining()
                if (remaining > 0) sb.append(", full in about ").append(formatDuration(remaining / 1000))
            }
            pct <= 15 -> sb.append(" — getting low")
        }
        return sb.append('.').toString()
    }

    fun formatDuration(seconds: Long): String {
        val h = seconds / 3600
        val m = (seconds % 3600 + 59) / 60
        return when {
            h > 0 && m > 0 -> "${h}h ${m}m"
            h > 0 -> "$h hour" + if (h == 1L) "" else "s"
            else -> "$m minute" + if (m == 1L) "" else "s"
        }
    }
}

object Media {
    fun control(ctx: Context, action: MediaAction): String {
        val am = ctx.getSystemService(AudioManager::class.java)
        fun key(code: Int) {
            am.dispatchMediaKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, code))
            am.dispatchMediaKeyEvent(KeyEvent(KeyEvent.ACTION_UP, code))
        }
        return when (action) {
            MediaAction.PLAY -> { key(KeyEvent.KEYCODE_MEDIA_PLAY); "Playing." }
            MediaAction.PAUSE -> { key(KeyEvent.KEYCODE_MEDIA_PAUSE); "Paused." }
            MediaAction.TOGGLE -> { key(KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE); "Done." }
            MediaAction.NEXT -> { key(KeyEvent.KEYCODE_MEDIA_NEXT); "Skipped to the next track." }
            MediaAction.PREVIOUS -> { key(KeyEvent.KEYCODE_MEDIA_PREVIOUS); "Back to the previous track." }
            MediaAction.VOLUME_UP -> {
                am.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_RAISE, AudioManager.FLAG_SHOW_UI)
                "Volume up — ${volumePct(am)}%."
            }
            MediaAction.VOLUME_DOWN -> {
                am.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_LOWER, AudioManager.FLAG_SHOW_UI)
                "Volume down — ${volumePct(am)}%."
            }
            MediaAction.MUTE -> {
                am.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_TOGGLE_MUTE, AudioManager.FLAG_SHOW_UI)
                if (am.isStreamMute(AudioManager.STREAM_MUSIC)) "Media muted." else "Media unmuted."
            }
        }
    }

    private fun volumePct(am: AudioManager): Int {
        val max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC).coerceAtLeast(1)
        return am.getStreamVolume(AudioManager.STREAM_MUSIC) * 100 / max
    }
}

object Dnd {
    fun hasAccess(ctx: Context) = ctx.getSystemService(NotificationManager::class.java).isNotificationPolicyAccessGranted

    fun set(ctx: Context, on: Boolean): Pair<Boolean, String> {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        if (!nm.isNotificationPolicyAccessGranted) {
            return false to "I don't have Do Not Disturb access on the phone yet. Grant it in Argus › Settings › Permissions."
        }
        nm.setInterruptionFilter(if (on) NotificationManager.INTERRUPTION_FILTER_PRIORITY else NotificationManager.INTERRUPTION_FILTER_ALL)
        return true to if (on) "Do Not Disturb is on." else "Do Not Disturb is off."
    }
}

/** "Find my phone": ring the alarm sound at full alarm volume — audible even on silent. */
object Finder {
    private var player: MediaPlayer? = null
    private var restoreVolume: Int? = null
    private val main = Handler(Looper.getMainLooper())
    private val stopRunnable = Runnable { stopInternal() }
    private lateinit var appCtx: Context

    fun ring(ctx: Context, seconds: Int = 30): String {
        appCtx = ctx.applicationContext
        main.post {
            stopInternal()
            val am = appCtx.getSystemService(AudioManager::class.java)
            // Some phones refuse volume changes under Do Not Disturb: ring at the current volume then.
            runCatching {
                val before = am.getStreamVolume(AudioManager.STREAM_ALARM)
                am.setStreamVolume(AudioManager.STREAM_ALARM, am.getStreamMaxVolume(AudioManager.STREAM_ALARM), 0)
                restoreVolume = before
            }
            val uri = RingtoneManager.getActualDefaultRingtoneUri(appCtx, RingtoneManager.TYPE_ALARM)
                ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
            player = runCatching {
                MediaPlayer().apply {
                    setAudioAttributes(
                        AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_ALARM)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                            .build(),
                    )
                    setDataSource(appCtx, uri)
                    isLooping = true
                    prepare()
                    start()
                }
            }.getOrNull()
            appCtx.getSystemService(VibratorManager::class.java)?.defaultVibrator?.vibrate(
                VibrationEffect.createWaveform(longArrayOf(0, 600, 400), 0),
            )
            Notifications.postFinder(appCtx)
            ringing = true
            main.postDelayed(stopRunnable, seconds.coerceIn(5, 120) * 1000L)
        }
        return "Ringing the phone for ${seconds.coerceIn(5, 120)} seconds."
    }

    /** True while the find-my-phone sound is playing. */
    @Volatile
    var ringing: Boolean = false
        private set

    /** Stops the ringing (if any). Returns whether it was ringing. */
    fun stop(): Boolean {
        val was = ringing
        main.post { stopInternal() }
        return was
    }

    private fun stopInternal() {
        main.removeCallbacks(stopRunnable)
        player?.runCatching { stop(); release() }
        player = null
        if (::appCtx.isInitialized) {
            appCtx.getSystemService(VibratorManager::class.java)?.defaultVibrator?.cancel()
            restoreVolume?.let { v -> runCatching { appCtx.getSystemService(AudioManager::class.java).setStreamVolume(AudioManager.STREAM_ALARM, v, 0) } }
            Notifications.cancelFinder(appCtx)
        }
        restoreVolume = null
        ringing = false
    }
}

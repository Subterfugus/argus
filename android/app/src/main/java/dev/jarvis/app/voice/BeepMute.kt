package dev.jarvis.app.voice

import android.content.Context
import android.media.AudioManager
import android.util.Log

/**
 * Always-on listening restarts the phone's speech recognizer after every utterance (and after every few seconds of
 * silence), and Google's recognizer plays a start and a stop tone each time. Android has no switch for that tone, so
 * while always-on listening runs the streams it is played on are muted, and put back as soon as it stops:
 *  - the system stream for as long as always-on is on (key clicks and other system tones go quiet too);
 *  - the media stream only around each recognizer start and stop, never while Argus speaks (its voice is media),
 *    and not at all when something else is playing media (that would silence the user's music).
 * Only streams that weren't muted already are touched, and the ones muted are written down first, so a crash or a
 * force stop can't leave them muted: [restoreLeftovers] at app start puts them back.
 */
class BeepMute(private val ctx: Context) {
    private val am: AudioManager? get() = ctx.getSystemService(AudioManager::class.java)
    private val sp get() = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    private val held = HashSet<Int>()

    /** Mutes [stream] unless it's muted already (or Android refuses: Do Not Disturb rules). */
    fun mute(stream: Int) {
        if (stream in held) return
        val a = am ?: return
        if (runCatching { a.isStreamMute(stream) }.getOrDefault(true)) return
        if (stream == AudioManager.STREAM_MUSIC && runCatching { a.isMusicActive }.getOrDefault(true)) return
        // Written down before muting, so a crash in between still restores it.
        held += stream
        save()
        val ok = runCatching { a.adjustStreamVolume(stream, AudioManager.ADJUST_MUTE, 0) }
            .onFailure { Log.i(TAG, "can't mute stream $stream: ${it.message}") }
            .isSuccess
        if (!ok) {
            held -= stream
            save()
        }
    }

    /** Puts [stream] back if this class muted it. */
    fun unmute(stream: Int) {
        if (!held.remove(stream)) return
        runCatching { am?.adjustStreamVolume(stream, AudioManager.ADJUST_UNMUTE, 0) }
        save()
    }

    fun unmuteAll() {
        for (s in held.toList()) unmute(s)
    }

    private fun save() {
        sp.edit().putStringSet(KEY, held.map { it.toString() }.toSet()).apply()
    }

    companion object {
        private const val TAG = "BeepMute"
        private const val PREFS = "beep-mute"
        private const val KEY = "muted"

        /** App start: streams left muted by a run that ended without putting them back. */
        fun restoreLeftovers(ctx: Context) {
            val sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            val left = sp.getStringSet(KEY, emptySet()).orEmpty().mapNotNull { it.toIntOrNull() }
            if (left.isEmpty()) return
            val a = ctx.getSystemService(AudioManager::class.java)
            for (s in left) runCatching { a?.adjustStreamVolume(s, AudioManager.ADJUST_UNMUTE, 0) }
            sp.edit().remove(KEY).apply()
            Log.i(TAG, "put back ${left.size} stream(s) left muted")
        }
    }
}

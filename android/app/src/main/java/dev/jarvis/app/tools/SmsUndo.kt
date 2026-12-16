package dev.jarvis.app.tools

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import dev.jarvis.app.R
import dev.jarvis.app.service.Notifications
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull

/**
 * A few seconds to take back a text the PC asked the phone to send: "Texting Mom in 5 s" with Undo, then it goes.
 * Only for texts the PC sends (phone_send_sms); the phone's own offline texts already ask first on screen.
 * Without notification access there is nothing to press, so the text goes at once.
 */
object SmsUndo {
    const val WINDOW_MS = 5_000L
    private const val NOTIFICATION_BASE = 0x5400
    private val waiting = ConcurrentHashMap<String, CompletableDeferred<Unit>>()

    /** Line shown in the notification: "“Running late, 10 min”". Long texts are cut (the whole text still goes). */
    fun preview(message: String): String {
        val one = message.replace(Regex("\\s+"), " ").trim()
        return "“" + (if (one.length > 120) one.take(117).trimEnd() + "…" else one) + "”"
    }

    /** Waits out the window. True = send it; false = the user pressed Undo. */
    suspend fun hold(ctx: Context, to: String, message: String, windowMs: Long = WINDOW_MS): Boolean {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        if (nm == null || !nm.areNotificationsEnabled()) return true
        val id = UUID.randomUUID().toString()
        val nid = NOTIFICATION_BASE + (id.hashCode() and 0xff)
        val undone = CompletableDeferred<Unit>()
        waiting[id] = undone
        val undo = PendingIntent.getBroadcast(
            ctx, nid, Intent(ctx, SmsUndoReceiver::class.java).setAction(SmsUndoReceiver.ACTION).putExtra(SmsUndoReceiver.EXTRA_ID, id),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val n = Notification.Builder(ctx, Notifications.CH_APPROVALS)
            .setSmallIcon(R.drawable.ic_stat_jarvis)
            .setColor(0xFF8FD3FF.toInt())
            .setContentTitle("Texting $to in ${windowMs / 1000} s")
            .setContentText(preview(message))
            .setCategory(Notification.CATEGORY_REMINDER)
            .setOnlyAlertOnce(true)
            .setUsesChronometer(true)
            .setChronometerCountDown(true)
            .setWhen(System.currentTimeMillis() + windowMs)
            .setTimeoutAfter(windowMs + 1_000)
            .addAction(Notification.Action.Builder(null, "Undo", undo).build())
            .build()
        return try {
            runCatching { nm.notify(nid, n) }.onFailure { return true }
            withTimeoutOrNull(windowMs) { undone.await() } == null
        } finally {
            waiting.remove(id)
            runCatching { nm.cancel(nid) }
        }
    }

    fun undo(id: String): Boolean = waiting[id]?.complete(Unit) == true
}

class SmsUndoReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ACTION) return
        intent.getStringExtra(EXTRA_ID)?.let { SmsUndo.undo(it) }
    }

    companion object {
        const val ACTION = "dev.jarvis.app.action.SMS_UNDO"
        const val EXTRA_ID = "id"
    }
}

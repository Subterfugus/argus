package dev.jarvis.app.service

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import dev.jarvis.app.AssistActivity
import dev.jarvis.app.MainActivity
import dev.jarvis.app.R
import dev.jarvis.app.net.ConnState
import dev.jarvis.app.net.ConnStatus
import android.text.format.DateFormat
import dev.jarvis.app.net.ConnectionLostException
import dev.jarvis.app.net.NotConnectedException
import dev.jarvis.app.net.NotifyEvent
import dev.jarvis.app.graph
import dev.jarvis.app.net.isConnected
import dev.jarvis.app.reminders.Backups
import dev.jarvis.app.reminders.SnoozeRequest
import dev.jarvis.app.tools.Finder
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

object Notifications {
    const val CH_CONNECTION = "connection"
    const val CH_ALERTS = "alerts"
    const val CH_FINDER = "finder"
    /** Quiet hours: shown without sound or vibration. */
    const val CH_QUIET = "quiet"
    /** Replies to what you asked from this phone, when Argus isn't on screen. */
    const val CH_REPLIES = "replies"
    /** The PC waiting for you to approve something. */
    const val CH_APPROVALS = "approvals"
    /** Argus using the PC's screen (1.15): ongoing while a task runs, silent, with Stop. */
    const val CH_PC_SCREEN = "pc-screen"
    const val ID_CONNECTION = 1
    private const val ID_FINDER = 2
    private var nextId = 100

    private const val ACCENT = 0xFF8FD3FF.toInt()

    fun createChannels(ctx: Context) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannels(
            listOf(
                NotificationChannel(CH_CONNECTION, "PC connection", NotificationManager.IMPORTANCE_MIN).apply {
                    description = "Keeps Argus reachable from your PC. Silent."
                    setShowBadge(false)
                },
                NotificationChannel(CH_ALERTS, "Argus", NotificationManager.IMPORTANCE_HIGH).apply {
                    description = "Reminders, timers and messages from Argus."
                },
                NotificationChannel(CH_QUIET, "Argus (quiet hours)", NotificationManager.IMPORTANCE_LOW).apply {
                    description = "Reminders and timers during quiet hours. No sound or vibration."
                    setSound(null, null)
                    enableVibration(false)
                },
                NotificationChannel(CH_REPLIES, "Replies", NotificationManager.IMPORTANCE_HIGH).apply {
                    description = "Argus's answer to something you asked from this phone, when the app isn't open."
                },
                NotificationChannel(CH_APPROVALS, "Approvals", NotificationManager.IMPORTANCE_HIGH).apply {
                    description = "Your PC is waiting for you to approve an action."
                },
                // Default importance so it sits with the notifications, not folded into "Silent" behind the connection
                // one where Stop is a tap further away; no sound or vibration all the same.
                NotificationChannel(CH_PC_SCREEN, "Argus using your PC", NotificationManager.IMPORTANCE_DEFAULT).apply {
                    description = "Shown while Argus uses your PC's mouse and keyboard, or works in its browser, with Stop. Silent."
                    setShowBadge(false)
                    setSound(null, null)
                    enableVibration(false)
                },
                NotificationChannel(CH_FINDER, "Find my phone", NotificationManager.IMPORTANCE_HIGH).apply {
                    description = "Shown while the phone is ringing so you can find it."
                    setSound(null, null)
                },
            ),
        )
    }

    private fun canPost(ctx: Context) =
        ctx.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    private fun openApp(ctx: Context): PendingIntent = PendingIntent.getActivity(
        ctx, 0, Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    private fun ask(ctx: Context): PendingIntent = PendingIntent.getActivity(
        ctx, 1, Intent(ctx, AssistActivity::class.java).setAction(AssistActivity.ACTION_LISTEN).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    fun connection(ctx: Context, state: ConnState): Notification {
        return connection(ctx, ConnStatus.notification(state, System.currentTimeMillis(), DateFormat.is24HourFormat(ctx)))
    }

    fun connection(ctx: Context, text: String): Notification {
        return Notification.Builder(ctx, CH_CONNECTION)
            .setSmallIcon(R.drawable.ic_stat_jarvis)
            .setContentTitle("Argus")
            .setContentText(text)
            .setColor(ACCENT)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setCategory(Notification.CATEGORY_SERVICE)
            // Its own group: without one Android bundles it with Argus's alerts, replies and approval cards, and
            // the bundle (ongoing, like this one) shows only "Connected to …" with the alert folded away under it.
            .setGroup("connection")
            .setContentIntent(openApp(ctx))
            .addAction(Notification.Action.Builder(null, "Ask Argus", ask(ctx)).build())
            .setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
            .build()
    }

    /** Argus using the PC's screen: the ongoing notification (dev.jarvis.app.pc.PcActivity). */
    fun postComputer(ctx: Context, s: dev.jarvis.app.net.ComputerUseState, pc: String) {
        if (!dev.jarvis.app.pc.ComputerNotice.canPost(ctx)) return
        runCatching { dev.jarvis.app.pc.ComputerNotice.manager(ctx).notify(dev.jarvis.app.pc.ComputerNotice.ID, dev.jarvis.app.pc.ComputerNotice.build(ctx, s, pc, CH_PC_SCREEN, ACCENT)) }
    }

    /** A browser job on the PC: the ongoing notification (dev.jarvis.app.pc.PcActivity, 1.19). Same channel. */
    fun postBrowserJob(ctx: Context, s: dev.jarvis.app.net.BrowserJobState, pc: String) {
        if (!dev.jarvis.app.pc.ComputerNotice.canPost(ctx)) return
        runCatching { dev.jarvis.app.pc.ComputerNotice.manager(ctx).notify(dev.jarvis.app.pc.BrowserJobNotice.ID, dev.jarvis.app.pc.BrowserJobNotice.build(ctx, s, pc, CH_PC_SCREEN, ACCENT)) }
    }

    fun clearBrowserJob(ctx: Context) {
        runCatching { dev.jarvis.app.pc.ComputerNotice.manager(ctx).cancel(dev.jarvis.app.pc.BrowserJobNotice.ID) }
    }

    fun clearComputer(ctx: Context) {
        runCatching { dev.jarvis.app.pc.ComputerNotice.manager(ctx).cancel(dev.jarvis.app.pc.ComputerNotice.ID) }
    }

    /** Stop didn't reach the PC (it went out of reach): say so where the notification was. */
    fun computerStopFailed(ctx: Context, browserText: String? = null) {
        if (!canPost(ctx)) return
        val n = Notification.Builder(ctx, CH_ALERTS)
            .setSmallIcon(R.drawable.ic_stat_jarvis)
            .setContentTitle("Couldn't stop Argus on your PC")
            .setContentText(browserText ?: "Your PC didn't answer. Press Ctrl+Alt+End there, or the Stop on its screen.")
            .setColor(ACCENT)
            .setAutoCancel(true)
            .setContentIntent(openApp(ctx))
            .build()
        runCatching { ctx.getSystemService(NotificationManager::class.java).notify(dev.jarvis.app.pc.ComputerNotice.ID + 1, n) }
    }

    /** Opens Argus on [conversationId]. */
    fun openConversation(ctx: Context, conversationId: String, requestCode: Int): PendingIntent = PendingIntent.getActivity(
        ctx, requestCode,
        Intent(ctx, MainActivity::class.java)
            .setAction(MainActivity.ACTION_OPEN_CONVERSATION)
            .putExtra(MainActivity.EXTRA_CONVERSATION_ID, conversationId)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    /** Opens the app (that chat, when there is one) and has it tell the PC the reminder was seen. */
    private fun openAndAck(ctx: Context, conversationId: String?, timerId: String, requestCode: Int): PendingIntent = PendingIntent.getActivity(
        ctx, requestCode,
        Intent(ctx, MainActivity::class.java)
            .apply { if (conversationId != null) setAction(MainActivity.ACTION_OPEN_CONVERSATION).putExtra(MainActivity.EXTRA_CONVERSATION_ID, conversationId) else setAction(MainActivity.ACTION_SEEN_REMINDER) }
            .putExtra(MainActivity.EXTRA_ACK_TIMER, timerId)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    /** Stable Android id for a core notify event, so its actions can dismiss it. */
    fun idFor(eventId: String): Int = 1_000 + (eventId.hashCode() and 0x3FFFFFFF) % 1_000_000

    /**
     * A core `notify` event. Silent ones (quiet hours) go to the quiet channel; timers and reminders get three
     * snooze choices ([SnoozeChoices]; tap or swipe clears it); a conversation id makes the tap open that chat.
     */
    fun postNotify(ctx: Context, ev: NotifyEvent, fromPhone: Boolean = false) {
        if (!canPost(ctx)) return
        val id = idFor(ev.id)
        // A reminder that becomes a call unless it's answered: a tap, a swipe and "Got it" all tell the PC it was seen.
        val ackId = ev.timerId?.takeIf { ev.callInMin != null }
        val content = if (ackId != null) openAndAck(ctx, ev.conversationId, ackId, id * 4) else ev.conversationId?.let { openConversation(ctx, it, id * 4) } ?: openApp(ctx)
        val b = Notification.Builder(ctx, if (ev.silent) CH_QUIET else CH_ALERTS)
            .setSmallIcon(R.drawable.ic_stat_jarvis)
            .setContentTitle(ev.title)
            .setColor(ACCENT)
            .setAutoCancel(true)
            .setContentIntent(content)
        // The phone's own backup (the PC couldn't be reached): say so in the header.
        if (fromPhone) b.setSubText("From this phone")
        if (ev.body.isNotBlank()) {
            b.setContentText(ev.body).setStyle(Notification.BigTextStyle().bigText(ev.body))
        }
        ev.timerId?.let { timerId ->
            b.setCategory(Notification.CATEGORY_REMINDER)
            // Android shows three actions: with a call waiting, the last one is "Got it" instead of the longest snooze.
            val choices = SnoozeChoices.choices(System.currentTimeMillis()).let { if (ackId != null) it.take(2) else it }
            if (ackId != null) {
                val seen = timerAction(ctx, TimerActionReceiver.ACTION_DONE, timerId, id, id * 4 + 3, ev) { putExtra(TimerActionReceiver.EXTRA_ACK, true) }
                b.setDeleteIntent(seen)
                choices.forEachIndexed { i, c ->
                    val pi = timerAction(ctx, TimerActionReceiver.ACTION_SNOOZE, timerId, id, id * 4 + 1 + i, ev) {
                        putExtra(TimerActionReceiver.EXTRA_MINUTES, c.minutes)
                        putExtra(TimerActionReceiver.EXTRA_AT, c.at)
                    }
                    b.addAction(Notification.Action.Builder(null, c.label, pi).build())
                }
                b.addAction(Notification.Action.Builder(null, "Got it", seen).build())
            } else
            choices.forEachIndexed { i, c ->
                val pi = timerAction(ctx, TimerActionReceiver.ACTION_SNOOZE, timerId, id, id * 4 + 1 + i, ev) {
                    putExtra(TimerActionReceiver.EXTRA_MINUTES, c.minutes)
                    putExtra(TimerActionReceiver.EXTRA_AT, c.at)
                }
                b.addAction(Notification.Action.Builder(null, c.label, pi).build())
            }
        }
        ctx.getSystemService(NotificationManager::class.java).notify(id, b.build())
    }

    private fun timerAction(
        ctx: Context,
        action: String,
        timerId: String,
        notificationId: Int,
        requestCode: Int,
        ev: NotifyEvent,
        extra: Intent.() -> Unit = {},
    ): PendingIntent =
        PendingIntent.getBroadcast(
            ctx, requestCode,
            Intent(ctx, TimerActionReceiver::class.java)
                .setAction(action)
                .putExtra(TimerActionReceiver.EXTRA_TIMER_ID, timerId)
                .putExtra(TimerActionReceiver.EXTRA_NOTIFICATION_ID, notificationId)
                // What an offline Snooze needs to show it again from the phone.
                .putExtra(TimerActionReceiver.EXTRA_TITLE, ev.title)
                .putExtra(TimerActionReceiver.EXTRA_BODY, ev.body)
                .putExtra(TimerActionReceiver.EXTRA_CONVERSATION_ID, ev.conversationId)
                .apply(extra),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

    fun cancel(ctx: Context, id: Int) {
        ctx.getSystemService(NotificationManager::class.java).cancel(id)
    }

    fun postAlert(ctx: Context, title: String, body: String) {
        if (!canPost(ctx)) return
        val n = Notification.Builder(ctx, CH_ALERTS)
            .setSmallIcon(R.drawable.ic_stat_jarvis)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(Notification.BigTextStyle().bigText(body))
            .setColor(ACCENT)
            .setAutoCancel(true)
            .setContentIntent(openApp(ctx))
            .build()
        ctx.getSystemService(NotificationManager::class.java).notify(nextId++, n)
    }

    fun postAction(ctx: Context, title: String, body: String, intent: PendingIntent) {
        if (!canPost(ctx)) return
        val n = Notification.Builder(ctx, CH_ALERTS)
            .setSmallIcon(R.drawable.ic_stat_jarvis)
            .setContentTitle(title)
            .setContentText(body)
            .setColor(ACCENT)
            .setAutoCancel(true)
            .setContentIntent(intent)
            .setCategory(Notification.CATEGORY_REMINDER)
            .build()
        ctx.getSystemService(NotificationManager::class.java).notify(nextId++, n)
    }

    fun postFinder(ctx: Context) {
        if (!canPost(ctx)) return
        val stop = PendingIntent.getBroadcast(
            ctx, 2, Intent(ctx, FinderStopReceiver::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val n = Notification.Builder(ctx, CH_FINDER)
            .setSmallIcon(R.drawable.ic_stat_jarvis)
            .setContentTitle("Here I am")
            .setContentText("Ringing so you can find your phone")
            .setColor(ACCENT)
            .setOngoing(true)
            .setCategory(Notification.CATEGORY_ALARM)
            .setContentIntent(stop)
            .setDeleteIntent(stop)
            .addAction(Notification.Action.Builder(null, "Stop", stop).build())
            .build()
        ctx.getSystemService(NotificationManager::class.java).notify(ID_FINDER, n)
    }

    fun cancelFinder(ctx: Context) {
        ctx.getSystemService(NotificationManager::class.java).cancel(ID_FINDER)
    }
}

/**
 * The Snooze choices on a fired timer or reminder notification (and "Done" on ones posted by older builds).
 * Snooze goes to the PC; when the PC is out of reach the phone keeps the snooze itself (an alarm here) and hands it
 * to the PC when it's back.
 */
class TimerActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val notificationId = intent.getIntExtra(EXTRA_NOTIFICATION_ID, 0)
        val timerId = intent.getStringExtra(EXTRA_TIMER_ID)
        if (notificationId != 0) Notifications.cancel(context, notificationId)
        if (intent.action == ACTION_DONE && !timerId.isNullOrBlank() && intent.getBooleanExtra(EXTRA_ACK, false)) {
            // Seen (Got it, a swipe, a tap): tell the PC, which would otherwise phone about it. If the PC can't be
            // reached there's nothing to do here: it can't know, and it calls as asked.
            val pending = goAsync()
            val g = context.graph
            CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
                val release = g.holdConnection()
                try {
                    g.client.reconnectNow()
                    if (withTimeoutOrNull(8_000) { g.client.state.first { it.isConnected } } != null) runCatching { g.store.ackTimer(timerId) }
                } finally {
                    release()
                    pending.finish()
                }
            }
            return
        }
        if (intent.action != ACTION_SNOOZE || timerId.isNullOrBlank()) return // Done: it already fired; just clear it.
        val now = System.currentTimeMillis()
        val choice = SnoozeChoices.resolve(
            intent.getIntExtra(EXTRA_MINUTES, 10),
            intent.getLongExtra(EXTRA_AT, 0L),
            now,
        )
        val request = SnoozeRequest.create(timerId, choice.minutes, choice.at, now)
        val pending = goAsync()
        val g = context.graph
        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            val release = g.holdConnection()
            try {
                // "phone-…": made on this phone (offline reminder, test), unknown to the PC: snoozed here.
                val offline = Backups.testOffline || timerId.startsWith(Backups.PHONE_PREFIX)
                if (!offline) g.client.reconnectNow()
                val connected = !offline && withTimeoutOrNull(8_000) { g.client.state.first { it.isConnected } } != null
                // Tell the PC what this phone showed first, so it snoozes the run it knows went off.
                if (connected) runCatching { Backups.sync(context, g) }
                val err = if (connected) runCatching { g.store.snoozeTimer(request) }.exceptionOrNull() else NotConnectedException()
                if (err != null) {
                    // No answer, possibly lost: keep this exact snooze on the phone. Core refused (e.g. it went off over 12 h ago): say so.
                    val unreachable = err is NotConnectedException || err is TimeoutCancellationException || err is ConnectionLostException
                    if (unreachable) {
                        Backups.snoozeLocally(
                            context, request,
                            title = intent.getStringExtra(EXTRA_TITLE) ?: "Reminder",
                            body = intent.getStringExtra(EXTRA_BODY) ?: "",
                            conversationId = intent.getStringExtra(EXTRA_CONVERSATION_ID),
                        )
                    } else {
                        Notifications.postAlert(context, "Couldn't snooze", "It can't be snoozed any more. Ask Argus to remind you again.")
                    }
                }
            } finally {
                release()
                pending.finish()
            }
        }
    }

    companion object {
        const val ACTION_SNOOZE = "dev.jarvis.app.action.TIMER_SNOOZE"
        const val ACTION_DONE = "dev.jarvis.app.action.TIMER_DONE"
        const val EXTRA_TIMER_ID = "timerId"
        const val EXTRA_NOTIFICATION_ID = "notificationId"
        const val EXTRA_TITLE = "title"
        const val EXTRA_BODY = "body"
        const val EXTRA_CONVERSATION_ID = "conversationId"
        const val EXTRA_MINUTES = "minutes"
        const val EXTRA_AT = "at"
        /** With ACTION_DONE: tell the PC the reminder was seen (it has a call waiting on it). */
        const val EXTRA_ACK = "ack"
    }
}

class FinderStopReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        Finder.stop()
    }
}
